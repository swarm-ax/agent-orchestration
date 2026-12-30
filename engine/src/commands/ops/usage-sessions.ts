// Bulk `usage --from claude|codex` capture (orch_usage.py `_claude_requests`, `_codex_turns`,
// `_entry`). Sessions are only read; a partial capture, or anything the two languages could read differently, defers the run.
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { join } from "node:path";

import { pythonRegex } from "../../parity/regex.ts";
import { deferNow } from "../selection/types.ts";
import { fromCwd } from "./files.ts";
import { words, type OpsContext } from "./result.ts";
import {
  codexTurns,
  map,
  metric,
  rowsOf,
  tryStampOf,
  stampOf,
  validRunId,
  type Instant,
  type Obj,
  type Observation,
  type RecordEvidence,
} from "./usage-codex.ts";
import { entryOf, lookupIn, type SessionRow, type Source } from "./usage-entry.ts";
import {
  MAPPED_USAGE_SPOOL_BYTES,
  MappedUsageSpool,
  stampInWindow,
  stampBeforeOrEq,
  type AttrFn,
  type MapFromEvidence,
  type SessionWindow,
  type ThreadAttr,
} from "./usage-store.ts";

export { entryOf, lookupIn, MODEL, USAGE_METRICS } from "./usage-entry.ts";
export { singleObservation, t3Observations } from "./usage-input.ts";
export { importAntigravity } from "./usage-antigravity.ts";
export { floatRepr, tryStampOf, stampOf, validRunId, type Instant } from "./usage-codex.ts";

export type { Source } from "./usage-entry.ts";
export type Capture = {
  source: Source;
  root: string;
  limit: number;
  assets: string;
  since?: Instant | undefined;
};

const COUNTERS = words(
  "input_tokens cache_read_input_tokens cache_creation_input_tokens output_tokens",
);
const ASCII = pythonRegex(String.raw`^[\x20-\x7e]*\Z`);
const ID = pythonRegex(String.raw`^[A-Za-z0-9._:-]{1,200}\Z`);

/** `_claude_requests`: one observation per assistant request that carries usage. */
function claudeRequests(rows: Obj[], record?: RecordEvidence): Observation[] {
  const seen = new Set<string>();
  const out: Observation[] = [];
  for (const row of rows) {
    const message = map(row.message);
    if (row.type !== "assistant" || message.model === "<synthetic>") continue;
    const sidechain = row.isSidechain === true;
    if (record !== undefined && !sidechain) {
      record(row.sessionId, row.cwd, message.model, row.timestamp);
    }
    const usage = map(message.usage);
    const [fresh, read, write, output] = COUNTERS.map((name) => metric(usage[name]));
    if ([fresh, read, write, output].every((value) => value === undefined)) continue;
    const [kind, request] =
      (row.requestId ?? undefined) === undefined
        ? ["message", message.id]
        : ["request", row.requestId];
    let run: string | undefined;
    if (typeof request === "string" && ID.test(request)) {
      run = createHash("sha256").update(`["${kind}", "${request}"]`).digest("hex");
      if (seen.has(run)) continue;
      seen.add(run);
    }
    const total =
      fresh === undefined || read === undefined || write === undefined
        ? undefined
        : metric(fresh + read + write);
    const { model } = message;
    out.push({
      run,
      thread: sidechain ? row.agentId : row.sessionId,
      ended: row.timestamp,
      model: typeof model === "string" && !model.includes("/") ? model : undefined,
      tier: usage.speed,
      sidechain,
      metrics: {
        input_tokens: total,
        cached_input_tokens: read,
        cache_write_input_tokens: write,
        output_tokens: output,
        context_input_tokens: total,
        context_cached_input_tokens: read,
      },
    });
  }
  return out;
}

/** `--sessions`, or Claude's own projects folder; forms Python spells differently defer. */
export function sessionsRoot(given: string | undefined, ctx: OpsContext): string | undefined {
  let root = given;
  if (root === undefined) {
    const home = ctx.env.CLAUDE_CONFIG_DIR ?? "";
    const raw = home === "" ? (ctx.env.HOME ?? deferNow("home directory")) : home;
    // `join` would drop a `..` before the system follows the link in front of it.
    if (raw.startsWith("~") || raw.split("/").includes(".."))
      deferNow("the sessions path needs Python");
    root = join(raw, home === "" ? ".claude/projects" : "projects");
  } else if (
    root === "" ||
    root.startsWith("~") ||
    root.endsWith("/") ||
    root.split("/").includes("..")
  )
    deferNow("the sessions path form needs Python");
  const path = fromCwd(ctx.cwd, root);
  if (fs.statSync(path, { throwIfNoEntry: false })?.isDirectory() !== true) return undefined;
  return path;
}

/** `os.walk` order: a folder's files by name, then its folders; linked folders are not entered. */
function sessionFiles(folder: string, prefix: string): string[] {
  const files: string[] = [];
  const folders: string[] = [];
  for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
    if (!ASCII.test(entry.name)) deferNow("a session path needs Python");
    const path = join(folder, entry.name);
    if (entry.isDirectory()) folders.push(entry.name);
    else {
      // A link is read as its target; a linked folder is listed but not entered.
      const linked = entry.isSymbolicLink();
      const target = linked ? fs.statSync(path, { throwIfNoEntry: false }) : undefined;
      if (target?.isDirectory() === true) continue;
      if (!entry.name.startsWith(prefix) || !entry.name.endsWith(".jsonl")) continue;
      // Never opened: opening a FIFO would use up its writer.
      if (linked ? target?.isFile() !== true : !entry.isFile())
        deferNow("a session file needs Python");
      files.push(entry.name);
    }
  }
  return [
    ...files.toSorted().map((name) => join(folder, name)),
    ...folders.toSorted().flatMap((name) => sessionFiles(join(folder, name), prefix)),
  ];
}

/** `_source_snapshot`: one descriptor, read no further than the size it measured. */
function readSession(path: string, limit: number): Buffer {
  const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  try {
    const info = fs.fstatSync(fd);
    if (!info.isFile() || info.size > limit) return deferNow("a session file needs Python");
    const buffer = Buffer.alloc(info.size);
    let size = 0;
    for (let count = 1; count > 0 && size < info.size; size += count)
      count = fs.readSync(fd, buffer, size, info.size - size, null);
    return buffer.subarray(0, size);
  } finally {
    fs.closeSync(fd);
  }
}

type Skipped = { invalid: number; undated: number };
export type Captured = Skipped & { rows: (SessionRow & { skipped: Skipped })[] };

// Python checks IDs before timestamps. For mapped capture the entire transcript must
// contribute matching evidence, even when only recent observations reach the ledger.
function includeObservation(
  seen: Observation,
  since: Instant | undefined,
  counts: Skipped,
): seen is Observation & { run: string } {
  if (!validRunId(seen.run)) {
    counts.invalid++;
    return false;
  }
  if (since === undefined) return true;
  const ended = stampOf(seen.ended);
  if (ended === undefined) {
    counts.undated++;
    return false;
  }
  return stampBeforeOrEq(since, ended);
}

export function sessionRows(capture: Capture): Captured {
  const { source, root, limit, assets } = capture;
  const claude = source === "claude";
  const lookup = lookupIn(assets);
  const rows: Captured["rows"] = [];
  const counts = { invalid: 0, undated: 0 };
  for (const path of sessionFiles(root, claude ? "" : "rollout-")) {
    const read = rowsOf(readSession(path, limit));
    for (const seen of claude ? claudeRequests(read) : codexTurns(read)) {
      if (includeObservation(seen, capture.since, counts))
        rows.push({ ...entryOf(source, seen.run, seen, lookup), skipped: { ...counts } });
    }
  }
  return { rows, ...counts };
}

function resolveMappedAttr(
  source: Source,
  seen: Observation,
  aliases: ReadonlyMap<string, string>,
  nativeAttr: AttrFn,
  mappedAttr: AttrFn,
): { attr: ThreadAttr; usedMapping: boolean; alias: string | undefined } {
  const rawNative = nativeAttr(seen.thread);
  const native: ThreadAttr =
    source === "codex" && seen.sidechain === true && rawNative.role === "orchestrator"
      ? { role: "unknown", ref: undefined, repo: undefined }
      : rawNative;
  const alias = typeof seen.thread === "string" ? aliases.get(seen.thread) : undefined;
  if (seen.sidechain === true || alias === undefined)
    return { attr: native, usedMapping: false, alias: undefined };
  if (native.role !== "unknown" || native.ref !== undefined)
    return { attr: native, usedMapping: false, alias: undefined };
  const mapped = mappedAttr(alias);
  const usedMapping = mapped.role !== "unknown" || mapped.ref !== undefined;
  return { attr: mapped, usedMapping, alias: usedMapping ? alias : undefined };
}

type WindowMatch = { window: SessionWindow; sessions: Set<string> };

function uniqueAliases(candidates: ReadonlyMap<string, Set<string>>): Map<string, string> {
  const threadsBySession = new Map<string, Set<string>>();
  candidates.forEach((sessions, tid) => {
    for (const session of sessions) {
      const set = threadsBySession.get(session) ?? new Set<string>();
      set.add(tid);
      threadsBySession.set(session, set);
    }
  });
  const out = new Map<string, string>();
  threadsBySession.forEach((tids, session) => {
    if (tids.size !== 1) return;
    const tid = [...tids][0];
    if (tid !== undefined && candidates.get(tid)?.size === 1) out.set(session, tid);
  });
  return out;
}

function recordWindowMatch(
  evidence: MapFromEvidence,
  matches: Map<string, WindowMatch>,
  occupied: Set<string>,
  session: unknown,
  cwd: unknown,
  model: unknown,
  when: unknown,
): void {
  if (typeof session !== "string" || !ID.test(session)) return;
  const owners = evidence.explicit.get(session);
  if (owners === undefined && (typeof cwd !== "string" || typeof model !== "string")) return;
  const stamp = tryStampOf(when);
  if (stamp === undefined) {
    if (typeof when === "string" && when !== "") deferNow("a timestamp needs Python");
    return;
  }
  if (owners !== undefined) {
    for (const tid of owners) {
      for (const window of evidence.windowsByThread.get(tid) ?? []) {
        if (stampInWindow(window, stamp)) occupied.add(window.id);
      }
    }
    return;
  }
  const key = JSON.stringify([cwd, model]);
  for (const window of evidence.windowsByKey.get(key) ?? []) {
    if (!stampInWindow(window, stamp)) continue;
    const entry = matches.get(window.id) ?? { window, sessions: new Set<string>() };
    entry.sessions.add(session);
    matches.set(window.id, entry);
  }
}

function resolveInferredAliases(
  exact: ReadonlyMap<string, string>,
  matches: ReadonlyMap<string, WindowMatch>,
  occupied: ReadonlySet<string>,
): Map<string, string> {
  const candidates = new Map<string, Set<string>>();
  matches.forEach(({ window, sessions }, windowId) => {
    if (occupied.has(windowId)) return;
    const set = candidates.get(window.thread) ?? new Set<string>();
    candidates.set(window.thread, set);
    for (const session of sessions) set.add(session);
  });
  const merged = uniqueAliases(candidates);
  exact.forEach((tid, session) => {
    merged.set(session, tid);
  });
  return merged;
}

/**
 * Buffers observations through `MappedUsageSpool`, then streams them back line-by-line to apply
 * native-first attribution and alias mapping matching `orch_usage.py`.
 */
export function mappedSessionRows(
  capture: Capture,
  aliases: ReadonlyMap<string, string>,
  nativeAttr: AttrFn,
  mappedAttr: AttrFn,
  spoolMaxBytes = MAPPED_USAGE_SPOOL_BYTES,
  evidence?: MapFromEvidence,
): Captured {
  const { source, root, limit, assets } = capture;
  const claude = source === "claude";
  const lookup = lookupIn(assets);
  const spool = new MappedUsageSpool(spoolMaxBytes);
  const matches = new Map<string, WindowMatch>();
  const occupied = new Set<string>();
  const record: RecordEvidence | undefined =
    evidence !== undefined && evidence.windowsByKey.size > 0
      ? (session, cwd, model, when) =>
          recordWindowMatch(evidence, matches, occupied, session, cwd, model, when)
      : undefined;
  try {
    const counts = { invalid: 0, undated: 0 };
    for (const path of sessionFiles(root, claude ? "" : "rollout-")) {
      const read = rowsOf(readSession(path, limit));
      for (const seen of claude ? claudeRequests(read, record) : codexTurns(read, record)) {
        spool.write(seen);
      }
    }
    const effective =
      record !== undefined ? resolveInferredAliases(aliases, matches, occupied) : aliases;
    const rows: Captured["rows"] = [];
    for (const line of spool.readLines()) {
      const seen = JSON.parse(line) as Observation;
      if (!includeObservation(seen, capture.since, counts)) continue;
      const { attr, usedMapping, alias } = resolveMappedAttr(
        source,
        seen,
        effective,
        nativeAttr,
        mappedAttr,
      );
      rows.push({
        ...entryOf(source, seen.run, seen, lookup, attr, usedMapping, alias),
        skipped: { ...counts },
      });
    }
    return { rows, ...counts };
  } finally {
    spool.close();
  }
}
