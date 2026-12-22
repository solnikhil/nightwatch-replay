/**
 * Crew mailbox: roles hand work to each other as deliveries in one Omega mailbox session.
 * A claim is a lease (it expires if the claimer dies); an ack means done. Send is idempotent: the delivery id is
 * derived from the message, so replaying a step after a kill never queues the same handoff twice.
 */
import crypto from 'node:crypto';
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

export const DEFAULT_CLAIM_LEASE_MS = 3 * 60_000;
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
    return new CrewMailbox(backing, sessionId);
  }

  /** Delivery id for a handoff: the same handoff always gets the same id. */
  static deliveryId(from: CrewRole, to: CrewRole, message: CrewMessage): string {
    const key = [from, to, message.kind, message.jobId, message.attempt, message.commit ?? ''].join('|');
    return `d-${crypto.createHash('sha256').update(key).digest('hex').slice(0, 24)}`;
  }

  /** Queues a handoff. Returns the existing delivery (created=false) when this handoff was already sent. */
  async send(
    from: CrewRole,
    to: CrewRole,
    message: CrewMessage,
  ): Promise<{ delivery: AgentMailboxDelivery; created: boolean }> {
    const content = encodeMessage(message);
    const id = CrewMailbox.deliveryId(from, to, message);
    const existing = await this.store.getDelivery(id);
    if (existing) return { delivery: existing, created: false };
    const delivery = await this.store.appendDelivery({
      id,
      sessionId: this.sessionId,
      requiresAck: true,
      message: { from: ep(from), to: ep(to), intent: 'handoff', content },
    }, { caller: ep(from) });
    return { delivery, created: true };
  }

  /**
   * Claims the next delivery for `role` under a lease, or returns undefined. A body that is not a valid crew
   * message is acknowledged as failed and skipped, so one bad message cannot block the queue.
   */
  async claimNext(role: CrewRole, leaseMs = DEFAULT_CLAIM_LEASE_MS, now?: string): Promise<ClaimedMessage | undefined> {
    for (let guard = 0; guard < 50; guard++) {
      const delivery = await this.store.claimNextDelivery(
        { sessionId: this.sessionId, toId: role },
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
    return this.store.acknowledgeDelivery(
      deliveryId,
      { status, by: ep(role), ...(summary ? { summary } : {}) },
      { caller: ep(role), requireCaller: true },
    );
  }

  /** Every delivery in this run, with its status. The Reporter reads this. */
  async snapshot(): Promise<AgentMailboxSnapshot> {
    return this.store.snapshot(this.sessionId);
  }

  async deliveries(): Promise<AgentMailboxDelivery[]> {
    return this.store.listDeliveries({ sessionId: this.sessionId });
  }
}
