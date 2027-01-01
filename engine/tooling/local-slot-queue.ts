import { lstatSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

import { readText } from "./cgroup.ts";
import { refuse, tryLock } from "./scratch-dir.ts";

// tools/local_slot_queue.py mirrors this on-disk protocol. The gate serializes registration,
// admission and cleanup. Each numbered ticket has a kernel-released lifetime lock, even after
// admission. A holder.json marks admission and is used only for diagnostics.
type Holder = { slot: string; pid: number; command: string; started: number };
type Status = { position: number; holders: Holder[] };
type SlotQueue = {
  attempt<T>(report: boolean, work: (status: Status) => T): T;
  admit(slot: string): void;
  sample(): number;
  leave(release?: () => void): void;
};
const sleep = new Int32Array(new SharedArrayBuffer(4));

function gate<T>(directory: string, work: () => T): T {
  for (;;) {
    const lock = tryLock(join(directory, "gate.sqlite"));
    if (lock === undefined) {
      Atomics.wait(sleep, 0, 0, 10);
      continue;
    }
    try {
      return work();
    } finally {
      lock.close();
    }
  }
}

function tickets(directory: string): number[] {
  return readdirSync(directory)
    .filter((name) => /^[1-9][0-9]*$/u.test(name))
    .map(Number)
    .toSorted((a, b) => a - b);
}

function holderAt(entry: string): Holder | undefined {
  try {
    return JSON.parse(readText(join(entry, "holder.json"))) as Holder;
  } catch {
    return undefined;
  }
}

function inspect(directory: string, own: number, report: boolean): Status {
  const status: Status = { position: 1, holders: [] };
  for (const number of tickets(directory)) {
    if (number === own) continue;
    if (!report && number > own) break;
    const entry = join(directory, String(number));
    const path = join(entry, "owner.sqlite");
    const lock =
      lstatSync(path, { throwIfNoEntry: false }) === undefined ? null : tryLock(path, false);
    if (lock !== undefined) {
      lock?.close();
      rmSync(entry, { recursive: true });
      continue;
    }
    const holder = holderAt(entry);
    if (holder !== undefined) status.holders.push(holder);
    else if (number < own) {
      status.position++;
      if (!report) break;
    }
  }
  return status;
}

function commandName(): string {
  const script = process.argv[1];
  const target =
    process.argv[2] === "slot" && process.argv[3] === "--" ? process.argv[4] : undefined;
  if (target !== undefined) return basename(target);
  const executable = basename(process.execPath);
  const inline = process.execArgv.some((arg) => ["-e", "--eval", "-p", "--print"].includes(arg));
  return script === undefined || inline ? executable : `${executable} ${basename(script)}`;
}

export function enterSlotQueue(pool: string, kind: string): SlotQueue {
  const directory = join(pool, `.queue-${kind}`);
  if (lstatSync(directory, { throwIfNoEntry: false }) === undefined)
    mkdirSync(directory, { recursive: true, mode: 0o700 });
  const info = lstatSync(directory);
  if (!info.isDirectory() || info.uid !== process.getuid?.()) refuse(directory, "directory");
  const ticket = gate(directory, () => {
    const number = (tickets(directory).at(-1) ?? 0) + 1;
    const entry = join(directory, String(number));
    mkdirSync(entry, { mode: 0o700 });
    const path = join(entry, "owner.sqlite");
    const owner = tryLock(path);
    if (owner === undefined) refuse(path, "lock");
    return { number, entry, owner };
  });
  const { number, entry, owner } = ticket;
  let started: number | undefined;
  return {
    attempt<T>(report: boolean, work: (status: Status) => T): T {
      return gate(directory, () => work(inspect(directory, number, report)));
    },
    admit(slot: string): void {
      const holder = { slot, pid: process.pid, command: commandName(), started: Date.now() };
      writeFileSync(join(entry, "holder.json"), JSON.stringify(holder), { mode: 0o600 });
      started = performance.now();
    },
    sample(): number {
      return Number(/^\[([0-9]{1,15})\]$/u.exec(readText(join(directory, "duration")))?.[1] ?? 0);
    },
    leave(release?: () => void): void {
      try {
        gate(directory, () => {
          release?.();
          owner.close();
          rmSync(entry, { recursive: true });
          if (started !== undefined && release !== undefined)
            writeFileSync(
              join(directory, "duration"),
              `[${Math.round(performance.now() - started)}]\n`,
              {
                mode: 0o600,
              },
            );
        });
      } finally {
        if (owner.isOpen) owner.close();
      }
    },
  };
}

export function describeSlotWait(
  pool: string,
  names: string[],
  eligible: (name: string) => boolean,
  status: Status,
  sample: number,
): string {
  const now = Date.now();
  const remaining: number[] = [];
  const holders: string[] = [];
  let busy = 0;
  const capacity = names.filter(eligible).length;
  for (const name of names) {
    const db = tryLock(join(pool, name), false);
    if (db !== undefined) {
      db.close();
      continue;
    }
    const holder = status.holders.find((candidate) => candidate.slot === name);
    if (eligible(name)) busy++;
    if (holder === undefined) {
      holders.push(`${name}: holder unknown`);
      continue;
    }
    const elapsed = Math.max(0, now - holder.started);
    const command = JSON.stringify(holder.command);
    holders.push(`pid ${holder.pid} (${command}, ${Math.floor(elapsed / 1_000)}s)`);
    if (eligible(name) && elapsed < sample) remaining.push(sample - elapsed);
  }
  let eta = "";
  if (capacity > 0 && remaining.length === capacity) {
    const steps = status.position - 1;
    const first = remaining.toSorted((a, b) => a - b)[steps % capacity] ?? 0;
    const seconds = Math.ceil((first + Math.floor(steps / capacity) * sample) / 1_000);
    eta = `; estimated wait ~${seconds}s (based on the last completed hold)`;
  }
  const detail = holders.length ? holders.join(", ") : "none";
  return `queue position ${status.position}; ${busy} eligible slots busy; holders: ${detail}${eta}`;
}
