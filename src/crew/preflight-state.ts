/** Preflight checks on crew state: STOP file, controller lease, and the mailbox and journal files. Reads only. */
import fs from 'node:fs';
import path from 'node:path';
import { FileAgentMailboxStore } from '@future-agi/omega-core';
import type { PreflightCheckItem } from '../preflight.js';
import { CrewJournal } from './journal.js';
import { RunLease } from './lease.js';

function item(id: string, label: string, problem: string | undefined, ok: string): PreflightCheckItem {
  return { id, label, status: problem ? 'fail' : 'pass', summary: problem ?? ok };
}

async function unreadable(file: string, open: () => Promise<unknown>): Promise<string | undefined> {
  if (!fs.existsSync(file)) return undefined;
  try {
    JSON.parse(fs.readFileSync(file, 'utf8'));
    await open();
    return undefined;
  } catch (error) {
    return `${path.basename(file)} does not open: ${error instanceof Error ? error.message : String(error)}`;
  }
}

export async function checkCrewState(stateDir: string, stopFilePath?: string): Promise<PreflightCheckItem[]> {
  const file = (name: string) => path.join(path.resolve(stateDir), name);
  const stopFile = path.resolve(stopFilePath ?? file('STOP'));
  const holder = RunLease.liveOwner(file('controller.lease'));
  const problems = [
    await unreadable(file('mailbox.json'), () => new FileAgentMailboxStore(file('mailbox.json')).listDeliveries({})),
    await unreadable(file('journal.json'), () => CrewJournal.open(file('journal.json')).records()),
  ].filter((p): p is string => p !== undefined);
  return [
    item('crew_stop_file', 'Crew STOP File', fs.existsSync(stopFile) ? `STOP file present: ${stopFile}` : undefined, 'No STOP file.'),
    item('crew_lease', 'Crew Controller Lease', holder ? `Held by a live controller (owner ${holder.owner}).` : undefined, 'No live controller holds the lease.'),
    item('crew_state_files', 'Crew Mailbox & Journal', problems.join('; ') || undefined, 'Mailbox and journal open cleanly (or do not exist yet).'),
  ];
}
