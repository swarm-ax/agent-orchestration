// Read-only thread snapshot inspection for `ledger-check` (`_snapshots` in orch_snapshot.py and
// `_ledger_active_attempts` in orch_ledger_audit.py). Non-exact shapes defer silently.
import { isUtf8 } from "node:buffer";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { strip as pyStrip } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { cleanRef } from "../../projection/clean-ref.ts";
import { deferNow } from "../shared/result.ts";

const SUFFIX = ".threads.json";
const OPEN = new Set("queued running waiting idle held quota".split(" "));
const CLOSED = new Set(
  "closed complete completed done landed merged cancelled canceled aborted".split(" "),
);
const WAIT_KINDS = new Set("command approval provider-reset".split(" "));
const ROLES = new Set("implementer reviewer orchestrator".split(" "));
const WORK_TYPE = pythonRegex(String.raw`^[a-z][a-z0-9_-]*\Z`);
const SIGNAL_ASCII = pythonRegex(String.raw`^[A-Za-z0-9_.-]+\Z`);
const NON_ASCII = pythonRegex(String.raw`[^\x00-\x7f]`);
const NAN_INF = pythonRegex(String.raw`\b(?:NaN|-?Infinity)\b`);
const SUSPICIOUS = pythonRegex(
  String.raw`[/\\]|^\.|^t3-[a-f0-9]{6,}\Z|^wt(?:-|\Z)|-[a-f0-9]{8,}\Z`,
  "i",
);
const isObj = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);
const nonEmpty = (v: unknown): v is string => typeof v === "string" && pyStrip(v) !== "";
const plainPlan = (name: string): string =>
  name.length > 50 || Array.from(name).length !== name.length
    ? deferNow("snapshot plan label needs Python")
    : name;

type SnapThread = { id: string; ref: string; state: string; role: string };
type Snap = { repo: string; threads: SnapThread[] };

function parseThread(raw: unknown): SnapThread | undefined {
  if (!isObj(raw)) return undefined;
  const { id, ref, state, role, work_type: wt, wait_kind: wk } = raw;
  if (!nonEmpty(id) || !nonEmpty(ref) || !nonEmpty(state) || typeof role !== "string")
    return undefined;
  if ((!OPEN.has(state) && !CLOSED.has(state)) || !ROLES.has(role)) return undefined;
  if (Object.hasOwn(raw, "work_type") && (typeof wt !== "string" || !WORK_TYPE.test(wt)))
    return undefined;
  if (Object.hasOwn(raw, "wait_kind") && (typeof wk !== "string" || !WAIT_KINDS.has(wk)))
    return undefined;
  if (
    ["notifies", "pending_work"].some((k) => Object.hasOwn(raw, k) && typeof raw[k] !== "boolean")
  )
    return undefined;
  return { id, ref, state, role };
}

function parseSnapshot(value: unknown): Snap | undefined {
  if (!isObj(value)) return undefined;
  const { repo, threads: rawThreads, owner_thread: owner, signals } = value;
  if (typeof repo !== "string" || repo === "" || repo === "unknown") return undefined;
  if (pyStrip(repo) !== repo) deferNow("snapshot repo needs Python");
  if (SUSPICIOUS.test(repo) || !Array.isArray(rawThreads)) return undefined;
  const threads: SnapThread[] = [];
  const ids = new Set<string>();
  for (const raw of rawThreads) {
    const thread = parseThread(raw);
    if (thread === undefined || ids.has(thread.id)) return undefined;
    ids.add(thread.id);
    threads.push(thread);
  }
  if (Object.hasOwn(value, "owner_thread")) {
    if (typeof owner !== "string") deferNow("snapshot owner_thread needs Python");
    if (!ids.has(owner)) return undefined;
  }
  if (Object.hasOwn(value, "signals")) {
    if (!Array.isArray(signals)) return undefined;
    for (const s of signals) {
      if (typeof s !== "string") return undefined;
      if (NON_ASCII.test(s)) deferNow("non-ASCII snapshot signal needs Python");
      if (!SIGNAL_ASCII.test(s)) return undefined;
    }
  }
  return { repo, threads };
}

function readSnapshotFile(path: string): Snap | undefined {
  const bytes = readFileSync(path);
  if (!isUtf8(bytes)) deferNow("snapshot encoding needs Python");
  const text = bytes.toString("utf8");
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    if (NAN_INF.test(text)) deferNow("snapshot constant needs Python");
    return undefined;
  }
  return parseSnapshot(data);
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
    const plan = plainPlan(name.slice(0, -SUFFIX.length));
    const snap = readSnapshotFile(join(plansDir, name));
    if (snap === undefined) {
      note("unreadable thread snapshot(s)", plan);
      continue;
    }
    const repo = repoKey(snap.repo);
    for (const thread of snap.threads) {
      const ref = cleanRef(thread.ref) ?? "item";
      const key = JSON.stringify([repo, ref, thread.role]);
      if (OPEN.has(thread.state)) active.set(key, (active.get(key) ?? 0) + 1);
      if (thread.state !== "queued" && !selections.has(key))
        note("delegation(s) without a select", `${plan}: ${ref} (${thread.role})`);
    }
  }
  return active;
}
