// Files of the local tick, all in the plans dir:
//   .conversations.snapshot.json  the snapshot it reads unless `--snapshot` names another
//   .conversations.local.json     its claim state, written atomically
//   .conversations.tick.json      Python's claim state: its days are honoured, never rewritten
//   .supervision.envelopes.jsonl  one appended line per envelope
import { appendFileSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";

import type { SupervisionEnvelope } from "./envelope.ts";

export const SNAPSHOT = ".conversations.snapshot.json";
const STATE = ".conversations.local.json";
const PYTHON_STATE = ".conversations.tick.json";
const OUTBOX = ".supervision.envelopes.jsonl";

/** File text, or undefined when it does not exist; other read errors throw. */
export function readText(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function days(text: string | undefined): Record<string, string> {
  const parsed = JSON.parse(text ?? "{}") as { days?: unknown };
  const found = parsed.days;
  return typeof found === "object" && found !== null ? (found as Record<string, string>) : {};
}

/** This runner's claim days over Python's; unreadable Python state counts as none. */
export function readClaims(plansDir: string): Record<string, string> {
  let python: Record<string, string> = {};
  try {
    python = days(readText(join(plansDir, PYTHON_STATE)));
  } catch {
    python = {};
  }
  return { ...python, ...days(readText(join(plansDir, STATE))) };
}

/** Envelopes first, then the claims: a crash in between repeats an envelope, never loses one. */
export function record(
  plansDir: string,
  sent: readonly SupervisionEnvelope[],
  state: Record<string, unknown>,
): void {
  for (const envelope of sent) {
    appendFileSync(join(plansDir, OUTBOX), JSON.stringify(envelope) + "\n", { mode: 0o600 });
  }
  const path = join(plansDir, STATE);
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(state) + "\n", { mode: 0o600 });
  renameSync(temp, path);
}
