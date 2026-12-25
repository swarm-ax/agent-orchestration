// Read-only thread snapshot inspection for `ledger-check` (`_snapshots` in orch_snapshot.py and
// `_ledger_active_attempts` in orch_ledger_audit.py).
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { strip as pyStrip } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { cleanRef } from "../../projection/clean-ref.ts";

const SUFFIX = ".threads.json";
const OPEN_STATES = new Set(["queued", "running", "waiting", "idle", "held", "quota"]);
const CLOSED_STATES = new Set([
  "closed",
  "complete",
  "completed",
  "done",
  "landed",
  "merged",
  "cancelled",
  "canceled",
  "aborted",
]);
const WAIT_KINDS = new Set(["command", "approval", "provider-reset"]);
const ROLES = new Set(["implementer", "reviewer", "orchestrator"]);
const WORK_TYPE = pythonRegex(String.raw`^[a-z0-9][a-z0-9-]{0,31}\Z`);
const SUSPICIOUS = pythonRegex(
  String.raw`[/\\]|^\.|^t3-[a-f0-9]{6,}\Z|^wt(?:-|\Z)|-[a-f0-9]{8,}\Z`,
  "i",
);
const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const shown = (name: string, limit: number): string =>
  name.length <= limit ? name : `${name.slice(0, limit - 1)}…`;
const nonEmpty = (value: unknown): value is string =>
  typeof value === "string" && pyStrip(value) !== "";

function validThread(
  entry: unknown,
): entry is { id: string; ref: string; state: string; role: string } {
  if (!isPlainObject(entry)) return false;
  const { id, ref, state, role } = entry;
  if (!nonEmpty(id) || !nonEmpty(ref) || !nonEmpty(state)) return false;
  if (!OPEN_STATES.has(state) && !CLOSED_STATES.has(state)) return false;
  if (typeof role !== "string" || !ROLES.has(role)) return false;
  if (
    Object.hasOwn(entry, "work_type") &&
    (typeof entry.work_type !== "string" || !WORK_TYPE.test(entry.work_type))
  )
    return false;
  if (
    Object.hasOwn(entry, "wait_kind") &&
    (typeof entry.wait_kind !== "string" || !WAIT_KINDS.has(entry.wait_kind))
  )
    return false;
  for (const key of ["notifies", "pending_work"])
    if (Object.hasOwn(entry, key) && typeof entry[key] !== "boolean") return false;
  return true;
}

function validSnapshot(
  value: unknown,
): value is { repo: string; threads: { id: string; ref: string; state: string; role: string }[] } {
  if (!isPlainObject(value)) return false;
  const { repo, threads } = value;
  if (typeof repo !== "string" || repo === "" || repo === "unknown" || SUSPICIOUS.test(repo))
    return false;
  if (!Array.isArray(threads) || !threads.every(validThread)) return false;
  const ids = new Set(threads.map((thread) => thread.id));
  if (ids.size !== threads.length) return false;
  if (
    Object.hasOwn(value, "owner_thread") &&
    (typeof value.owner_thread !== "string" || !ids.has(value.owner_thread))
  )
    return false;
  if (Object.hasOwn(value, "signals")) {
    const signals = value.signals;
    if (!Array.isArray(signals) || !signals.every((item) => typeof item === "string")) return false;
  }
  return true;
}

/** Counts open attempts and notes unreadable snapshots or unlogged delegations. */
export function snapshotAttempts(
  plansDir: string,
  selections: ReadonlySet<string>,
  repoKey: (name: string) => string,
  note: (reason: string, detail: string) => void,
): Map<string, number> {
  const active = new Map<string, number>();
  let names: string[];
  try {
    names = readdirSync(plansDir).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return active;
    throw error;
  }
  for (const name of names) {
    if (!name.endsWith(SUFFIX)) continue;
    const plan = name.slice(0, -SUFFIX.length);
    let data: unknown;
    try {
      data = JSON.parse(readFileSync(join(plansDir, name), "utf8"));
    } catch {
      note("unreadable thread snapshot(s)", shown(plan, 50));
      continue;
    }
    if (!validSnapshot(data)) {
      note("unreadable thread snapshot(s)", shown(plan, 50));
      continue;
    }
    const repo = repoKey(data.repo);
    for (const thread of data.threads) {
      const ref = cleanRef(thread.ref) ?? "item";
      const key = JSON.stringify([repo, ref, thread.role]);
      if (OPEN_STATES.has(thread.state)) active.set(key, (active.get(key) ?? 0) + 1);
      if (thread.state !== "queued" && !selections.has(key))
        note("delegation(s) without a select", `${shown(plan, 50)}: ${ref} (${thread.role})`);
    }
  }
  return active;
}
