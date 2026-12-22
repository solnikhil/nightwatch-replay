/**
 * Crew mailbox: roles hand work to each other as deliveries in one Omega mailbox session.
 * A claim is a lease (it expires if the claimer dies); an ack means done. Send is idempotent: the delivery id is
 * derived from the message, so replaying a step after a kill never queues the same handoff twice.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import {
  createAgentMailboxSession,
  FileAgentMailboxStore,
  type AgentMailboxDelivery,
  type AgentMailboxSnapshot,
  type AgentMailboxStore,
} from '@future-agi/omega-core';
import { encodeMessage, MessageError, validateMessage, type CrewMessage } from './messages.js';

export const CREW_ROLES = ['controller', 'scout', 'fixer', 'verifier', 'publisher', 'watcher', 'reporter'] as const;
export type CrewRole = (typeof CREW_ROLES)[number];

/** Who may send to whom. Anything else is refused by the mailbox policy. */
export const CREW_EDGES: ReadonlyArray<readonly [CrewRole, CrewRole]> = [
  ['controller', 'scout'],
  ['controller', 'reporter'],
  ['watcher', 'scout'],
  ['scout', 'fixer'],
  ['fixer', 'verifier'],
  ['fixer', 'reporter'],
  ['verifier', 'fixer'],
  ['verifier', 'publisher'],
  ['verifier', 'reporter'],
  ['publisher', 'watcher'],
  ['publisher', 'reporter'],
  ['watcher', 'verifier'],
  ['watcher', 'reporter'],
];

export const DEFAULT_CLAIM_LEASE_MS = 30_000;
const ep = (id: string) => ({ id, kind: 'agent' as const });

export interface ClaimedMessage {
  readonly deliveryId: string;
  readonly message: CrewMessage;
  readonly delivery: AgentMailboxDelivery;
}

export class CrewMailbox {
  private constructor(
    private readonly store: AgentMailboxStore,
    readonly sessionId: string,
    /** Omega cannot extend a claim, so renewals are kept here and honoured by `claimNext`. */
    private readonly renewalsFile: string,
  ) {}

  /** Opens (or creates) the run's mailbox session in `file`. Safe to call again after a restart. */
  static async open(file: string, runId: string, store?: AgentMailboxStore): Promise<CrewMailbox> {
    const backing = store ?? new FileAgentMailboxStore(file);
    const sessionId = `crew-${runId}`;
    if (!(await backing.getSession(sessionId))) {
      await backing.saveSession(
        createAgentMailboxSession({
          id: sessionId,
          objective: `Nightwatch crew run ${runId}`,
          participants: CREW_ROLES.map((role) => ({
            endpoint: ep(role),
            role: role === 'controller' ? ('main' as const) : ('worker' as const),
          })),
          policy: {
            requireAcknowledgement: true,
            defaultClaimLeaseMs: DEFAULT_CLAIM_LEASE_MS,
            maxDeliveryAttempts: 5,
            allowedPeerEdges: CREW_EDGES.map(([fromId, toId]) => ({ fromId, toId })),
          },
        }),
      );
    }
    return new CrewMailbox(backing, sessionId, `${file}.renewals.json`);
  }

  /** Delivery id for a handoff: the same handoff always gets the same id. */
  static deliveryId(from: CrewRole, to: CrewRole, message: CrewMessage): string {
    const parts = [from, to, message.kind, message.jobId, message.attempt, message.commit ?? ''];
    if ((message.kind === 'pr_ready' || message.kind === 'pr_blocked') && message.outcomeId) parts.push(message.outcomeId);
    const key = parts.join('|');
    return `d-${crypto.createHash('sha256').update(key).digest('hex').slice(0, 24)}`;
  }

  /** Queues a handoff. Returns the existing delivery (created=false) when this handoff was already sent. */
  async send(
    from: CrewRole,
    to: CrewRole,
    message: CrewMessage,
    why?: string,
  ): Promise<{ delivery: AgentMailboxDelivery; created: boolean }> {
    const content = encodeMessage(message);
    const id = CrewMailbox.deliveryId(from, to, message);
    const existing = await this.store.getDelivery(id);
    if (existing) return { delivery: existing, created: false };
    const delivery = await this.store.appendDelivery({
      id,
      sessionId: this.sessionId,
      requiresAck: true,
      message: { from: ep(from), to: ep(to), intent: 'handoff', content, ...(why ? { metadata: { why } } : {}) },
    }, { caller: ep(from) });
    return { delivery, created: true };
  }

  async pending(from: CrewRole, to: CrewRole, message: CrewMessage): Promise<boolean> {
    const delivery = await this.store.getDelivery(CrewMailbox.deliveryId(from, to, message));
    return delivery?.status === 'queued' || delivery?.status === 'claimed';
  }

  /**
   * Claims the next delivery for `role` under a lease, or returns undefined. A body that is not a valid crew
   * message is acknowledged as failed and skipped, so one bad message cannot block the queue.
   */
  async claimNext(role: CrewRole, leaseMs = DEFAULT_CLAIM_LEASE_MS, now?: string, threadId?: string): Promise<ClaimedMessage | undefined> {
    const claimed = await this.claimValid(role, leaseMs, now, threadId);
    await this.escalateDeadLetters();
    return claimed;
  }

  /**
   * A delivery that used up its attempts is dead-lettered by Omega; this turns each one into a `needs_human` for
   * the Reporter. Sending is idempotent, so a kill in between only means it is sent on the next call.
   */
  async escalateDeadLetters(): Promise<void> {
    for (const delivery of await this.deliveries()) {
      if (!delivery.metadata?.['deadLetter']) continue;
      let message: CrewMessage;
      try {
        message = validateMessage(delivery.message.content);
      } catch {
        continue;
      }
      await this.send('controller', 'reporter', {
        kind: 'needs_human',
        jobId: message.jobId,
        attempt: message.attempt,
        ...(message.commit ? { commit: message.commit } : {}),
        reason: `${delivery.message.to.id} used up all delivery attempts on ${message.kind}`,
      });
    }
  }

  /**
   * Gives a claimed delivery back without costing it anything: a fresh copy is queued, then the claimed one is
   * closed. In that order a kill can only leave a duplicate, which the roles' recorded results absorb.
   */
  async giveBack(claim: ClaimedMessage, role: CrewRole, reason: string): Promise<void> {
    const { from, content } = claim.delivery.message;
    const [base = claim.deliveryId] = claim.deliveryId.split('~');
    const copies = (await this.deliveries()).filter((d) => d.id.startsWith(`${base}~`)).length;
    await this.store.appendDelivery(
      {
        id: `${base}~${copies + 1}`,
        sessionId: this.sessionId,
        requiresAck: true,
        message: { from: ep(from.id), to: ep(role), intent: 'handoff', content, metadata: claim.delivery.message.metadata },
      },
      { caller: ep(from.id) },
    );
    await this.ack(claim.deliveryId, role, 'declined', `given back: ${reason}`);
  }

  /** Only the controller lease holder may call this, before it starts dispatching work. */
  async recoverClaims(): Promise<AgentMailboxDelivery[]> {
    const all = await this.deliveries();
    const byParent = new Map(all.filter((d) => d.parentDeliveryId).map((d) => [d.parentDeliveryId, d]));
    for (const d of all.filter((d) => d.status === 'claimed')) {
      if (!byParent.has(d.id)) {
        const id = `${d.id}.resume`;
        await this.store.appendDelivery({
          id, sessionId: d.sessionId, message: d.message, requiresAck: d.requiresAck,
          parentDeliveryId: d.id, threadId: id, attempts: Math.max(0, d.attempts - 1),
          metadata: { ...d.metadata, recoveryRedeliveredFrom: d.id },
        }, { caller: d.message.from });
      }
      await this.ack(d.id, d.message.to.id as CrewRole, 'declined', 'requeued after controller restart');
    }
    return (await this.deliveries()).filter((d) => d.status === 'queued' && d.metadata?.['recoveryRedeliveredFrom']);
  }

  /** Extends a claim while its role is still working. A dead process stops renewing and the claim lapses. */
  renew(deliveryId: string, leaseMs = DEFAULT_CLAIM_LEASE_MS, now?: string): void {
    const at = now ? Date.parse(now) : Date.now();
    this.writeRenewals({ ...this.renewals(), [deliveryId]: at + leaseMs });
  }

  /** Renews every third of a lease until the returned function is called. */
  keepAlive(deliveryId: string, leaseMs = DEFAULT_CLAIM_LEASE_MS): () => void {
    this.renew(deliveryId, leaseMs);
    const timer = setInterval(() => this.renew(deliveryId, leaseMs), Math.max(1, Math.floor(leaseMs / 3)));
    timer.unref();
    return () => clearInterval(timer);
  }

  private renewals(): Record<string, number> {
    try {
      return JSON.parse(fs.readFileSync(this.renewalsFile, 'utf8')) as Record<string, number>;
    } catch {
      return {};
    }
  }

  private writeRenewals(renewals: Record<string, number>): void {
    const tmp = `${this.renewalsFile}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(renewals));
    fs.renameSync(tmp, this.renewalsFile);
  }

  private async claimValid(role: CrewRole, leaseMs: number, now?: string, threadId?: string): Promise<ClaimedMessage | undefined> {
    const at = now ? Date.parse(now) : Date.now();
    const renewals = this.renewals();
    const held = (await this.deliveries()).some(
      (d) => d.message.to.id === role && d.status === 'claimed' && (renewals[d.id] ?? 0) > at,
    );
    // One worker per role: while its current claim is renewed, the role takes nothing else.
    if (held) return undefined;
    for (let guard = 0; guard < 50; guard++) {
      const delivery = await this.store.claimNextDelivery(
        { sessionId: this.sessionId, toId: role, ...(threadId ? { threadId } : {}) },
        ep(role),
        { leaseMs, caller: ep(role), ...(now ? { now } : {}) },
      );
      if (!delivery) return undefined;
      try {
        const message = validateMessage(delivery.message.content);
        return { deliveryId: delivery.id, message, delivery };
      } catch (error) {
        if (!(error instanceof MessageError)) throw error;
        await this.ack(delivery.id, role, 'failed', `invalid message: ${error.message}`);
      }
    }
    return undefined;
  }

  /** Marks a claimed delivery done (`handled`), or `failed`/`declined`/`blocked` with a reason. */
  async ack(
    deliveryId: string,
    role: CrewRole,
    status: 'handled' | 'failed' | 'declined' | 'blocked' = 'handled',
    summary?: string,
  ): Promise<AgentMailboxDelivery> {
    const delivery = await this.store.acknowledgeDelivery(
      deliveryId,
      { status, by: ep(role), ...(summary ? { summary } : {}) },
      { caller: ep(role), requireCaller: true },
    );
    const { [deliveryId]: done, ...rest } = this.renewals();
    if (done !== undefined) this.writeRenewals(rest);
    return delivery;
  }

  /** Every delivery in this run, with its status. The Reporter reads this. */
  async snapshot(): Promise<AgentMailboxSnapshot> {
    return this.store.snapshot(this.sessionId);
  }

  async deliveries(): Promise<AgentMailboxDelivery[]> {
    return this.store.listDeliveries({ sessionId: this.sessionId });
  }
}
