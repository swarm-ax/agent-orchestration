import { isUtf8 } from "node:buffer";
import { readdirSync } from "node:fs";
import { join } from "node:path";

// Read-only thread snapshot inspection for `ledger-check`; non-exact shapes defer silently.
import { rowTruthy } from "../../backlog/distinct.ts";
import { strip as pyStrip } from "../../core/yaml.ts";
import { pythonRegex as re } from "../../parity/regex.ts";
import { cleanRef } from "../../projection/clean-ref.ts";
import { readRegularFile } from "../../regular-file.ts";
import { repoKey as plainKey } from "../landing/identity.ts";
import { deferNow } from "../shared/result.ts";

const SUFFIX = ".threads.json";
const S = (s: string) => new Set(s.split(" "));
const OPEN = S("queued running waiting idle held quota");
const CLOSED = S("closed complete completed done landed merged cancelled canceled aborted");
const WAIT_KINDS = S("command approval provider-reset");
const ROLES = S("implementer reviewer orchestrator");
const WORK_TYPE = re(String.raw`^[a-z][a-z0-9_-]*\Z`);
const SIGNAL_ASCII = re(String.raw`^[A-Za-z0-9_.-]+\Z`);
const NON_ASCII = re(String.raw`[^\x00-\x7f]`);
const NAN_INF = re(String.raw`\b(?:NaN|-?Infinity)\b`);
const LONG_INT = re(String.raw`(?<![0-9])[0-9]{4301}`);
const SUSPICIOUS = re(String.raw`[/\\]|^\.|^t3-[a-f0-9]{6,}\Z|^wt(?:-|\Z)|-[a-f0-9]{8,}\Z`, "i");
const isObj = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown): v is string => typeof v === "string";
const plainPlan = (n: string): string =>
  n.length > 50 || Array.from(n).length !== n.length ? deferNow("snapshot plan label") : n;
const okOpt = (o: Record<string, unknown>, k: string, fn: (v: unknown) => boolean): boolean =>
  !Object.hasOwn(o, k) || fn(o[k]);

type SnapThread = { id: string; ref: string; state: string; role: string; progress: unknown };

function parseThread(raw: unknown): SnapThread | undefined {
  if (!isObj(raw)) return undefined;
  const { id, ref, state, role } = raw;
  const valid =
    [id, ref, state].every((v) => str(v) && pyStrip(v) !== "") &&
    str(role) &&
    ROLES.has(role) &&
    (OPEN.has(state as string) || CLOSED.has(state as string)) &&
    okOpt(raw, "work_type", (v) => str(v) && WORK_TYPE.test(v)) &&
    okOpt(raw, "wait_kind", (v) => str(v) && WAIT_KINDS.has(v)) &&
    ["notifies", "pending_work"].every((k) => okOpt(raw, k, (v) => typeof v === "boolean"));
  return valid
    ? {
        id: id as string,
        ref: ref as string,
        state: state as string,
        role,
        progress: raw.progress_at,
      }
    : undefined;
}

type Snapshot = { repo: string; threads: SnapThread[]; updated: unknown };

function parseSnapshot(value: unknown): Snapshot | undefined {
  if (!isObj(value)) return undefined;
  const { repo, threads: rawThreads, owner_thread: owner } = value;
  if (!str(repo) || repo === "" || repo === "unknown") return undefined;
  if (pyStrip(repo) !== repo) deferNow("snapshot repo needs Python");
  if (SUSPICIOUS.test(repo) || !Array.isArray(rawThreads)) return undefined;
  const threads: SnapThread[] = rawThreads.flatMap((r) => parseThread(r) ?? []);
  if (threads.length !== rawThreads.length) return undefined;
  const ids = new Set(threads.map((t) => t.id));
  if (ids.size !== threads.length) return undefined;
  const hasOwner = Object.hasOwn(value, "owner_thread");
  if (hasOwner && (!str(owner) || !ids.has(owner)))
    return str(owner) ? undefined : deferNow("snapshot owner_thread");
  if (
    !okOpt(
      value,
      "signals",
      (v) =>
        Array.isArray(v) &&
        v.every(
          (s) =>
            str(s) && (NON_ASCII.test(s) ? deferNow("non-ASCII signal") : SIGNAL_ASCII.test(s)),
        ),
    )
  )
    return undefined;
  return { repo, threads, updated: value.updated_at };
}

function deepJson(text: string): boolean {
  let d = 0;
  let inStr = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      if (c === "\\") i++;
      else if (c === '"') inStr = false;
    } else if (c === '"') inStr = true;
    else if ((c === "{" || c === "[") && ++d > 1000) return true;
    else if (c === "}" || c === "]") d--;
  }
  return false;
}

function readNames(dir: string): string[] {
  try {
    return readdirSync(dir, { encoding: "buffer" })
      .filter((raw) => raw.subarray(-SUFFIX.length).equals(Buffer.from(SUFFIX)))
      .map((raw) => (isUtf8(raw) ? raw.toString("utf8") : deferNow("non-UTF-8 snapshot name")))
      .sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

function matchesRepoFilter(
  data: unknown,
  repoKey: (name: string) => string,
  repoFilter: string,
): boolean {
  if (!isObj(data) || !str(data.repo)) return false;
  if (pyStrip(data.repo) !== data.repo) deferNow("snapshot repo needs Python");
  const matched = repoKey(data.repo) === repoFilter;
  // Python keys an unaliased snapshot by its raw name: a path is not its basename there.
  if (matched && plainKey(data.repo) !== data.repo) deferNow("snapshot repo needs Python");
  return matched;
}

type Tally = {
  selections: ReadonlySet<string>;
  active: Map<string, number>;
  note: (reason: string, detail: string) => void;
  recent: (stamp: unknown) => boolean;
};

/** The open attempts of one snapshot, and its current threads that have no select. */
function countThreads(plan: string, snap: Snapshot, repo: string, tally: Tally): void {
  const { selections, active, note, recent } = tally;
  for (const t of snap.threads) {
    const ref = cleanRef(t.ref) ?? "item";
    const key = JSON.stringify([repo, ref, t.role]);
    if (OPEN.has(t.state)) active.set(key, (active.get(key) ?? 0) + 1);
    const seen = rowTruthy(t.progress) ? t.progress : snap.updated;
    const current = OPEN.has(t.state) || recent(seen);
    if (t.state !== "queued" && !selections.has(key) && current)
      note("delegation(s) without a select", `${plan}: ${ref} (${t.role})`);
  }
}

export function snapshotAttempts(
  plansDir: string,
  selections: ReadonlySet<string>,
  repoKey: (name: string) => string,
  note: (reason: string, detail: string) => void,
  repoFilter?: string,
  /** Whether a closed thread last seen at this stamp still counts; by default every one does. */
  recent: (stamp: unknown) => boolean = () => true,
): Map<string, number> {
  const active = new Map<string, number>();
  for (const name of readNames(plansDir)) {
    const plan = plainPlan(name.slice(0, -SUFFIX.length));
    const bytes = readRegularFile(join(plansDir, name));
    const text = isUtf8(bytes) ? bytes.toString("utf8") : deferNow("snapshot encoding");
    if (LONG_INT.test(text) || deepJson(text)) deferNow("snapshot JSON limits");
    let data: unknown = null;
    try {
      data = JSON.parse(text);
    } catch {
      if (NAN_INF.test(text)) deferNow("snapshot constant");
      if (repoFilter !== undefined) continue;
    }
    if (repoFilter !== undefined && !matchesRepoFilter(data, repoKey, repoFilter)) continue;
    const snap = parseSnapshot(data);
    if (snap === undefined) {
      note("unreadable thread snapshot(s)", plan);
      continue;
    }
    countThreads(plan, snap, repoKey(snap.repo), { selections, active, note, recent });
  }
  return active;
}
