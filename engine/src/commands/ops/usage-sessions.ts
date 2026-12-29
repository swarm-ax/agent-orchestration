// Bulk `usage --from claude|codex` capture (orch_usage.py `_claude_requests`, `_codex_turns`,
// `_entry`). Sessions are only read; a partial capture, or anything the two languages could read differently, defers the run.
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { join } from "node:path";

import { pythonRegex } from "../../parity/regex.ts";
import * as models from "../../reviewer-selection/entry.ts";
import { deferNow } from "../selection/types.ts";
import { fromCwd, readIfPresent, skillFile } from "./files.ts";
import { words, type OpsContext } from "./result.ts";
import {
  codexTurns,
  map,
  metric,
  rowsOf,
  stampOf,
  tryStampOf,
  type Obj,
  type Observation,
  type RecordEvidence,
} from "./usage-codex.ts";
import {
  MAPPED_USAGE_SPOOL_BYTES,
  MappedUsageSpool,
  stampInWindow,
  type AttrFn,
  type MapFromEvidence,
  type SessionWindow,
  type ThreadAttr,
} from "./usage-store.ts";

export { tryStampOf } from "./usage-codex.ts";

export type SessionRow = {
  key: string;
  body: Record<string, unknown>;
  usedMapping?: boolean;
  isUnknown?: boolean;
};
export type Source = "claude" | "codex";
export type Capture = { source: Source; root: string; limit: number; assets: string };
const METRICS = words(
  "input_tokens output_tokens cached_input_tokens cache_write_input_tokens duration_ms context_input_tokens context_cached_input_tokens",
);
const COUNTERS = words(
  "input_tokens cache_read_input_tokens cache_creation_input_tokens output_tokens",
);
const ASCII = pythonRegex(String.raw`^[\x20-\x7e]*\Z`);
const ID = pythonRegex(String.raw`^[A-Za-z0-9._:-]{1,200}\Z`);
const RUN = pythonRegex(String.raw`^[A-Za-z0-9._:/-]{1,200}\Z`);
const MODEL = pythonRegex(String.raw`^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,199}\Z`);
/** The YAML reader folds `1234.0` into an integer, unlike Python: only `: 1234` on one line passes. */
const ODD_WINDOW = pythonRegex(
  String.raw`context_window(?!["']?[ \t]*:[ \t]*[0-9]+[ \t]*(?:[,}\]#\r\n]|\Z))`,
);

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

/** The one read of `catalog.local.yaml`, so the text checked is the text parsed. */
function readLocal(path: string): string | undefined {
  // Opening a FIFO would use up the writer that Python still needs.
  if (fs.statSync(path, { throwIfNoEntry: false })?.isFile() === false)
    deferNow("the local catalog needs Python");
  const text = readIfPresent(path, 1 << 20);
  if (text !== undefined && ODD_WINDOW.test(text))
    deferNow("this context_window form needs Python");
  return text?.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
}

type Lookup = (model: string) => models.CatalogModel | undefined;

/** `_usage_model_resolver`: the catalog is loaded only when a model has to be looked up. */
function lookupIn(assets: string): Lookup {
  let resolve: models.Resolve | undefined;
  const load = (): models.Resolve =>
    models.resolver(models.loadCatalog(skillFile("catalog.yaml"), assets, readLocal));
  return (model) => {
    resolve ??= load();
    return resolve(model, true, true)[0];
  };
}

const field = (value: number | undefined): Obj =>
  value === undefined ? { provenance: "unknown" } : { value, provenance: "observed" };

/** The `service_tier` keys of `_entry`, for an observation that names a tier. */
function tierFields(seen: Observation, thread?: unknown): Obj {
  if (typeof seen.tier !== "string") return {};
  if (!ASCII.test(seen.tier) || seen.tier.length > 200) return deferNow("a tier needs Python");
  const tier = seen.tier.trim();
  if (tier === "") return {};
  const started = stampOf(seen.started);
  const identity = thread !== undefined && thread !== "" ? thread : seen.thread;
  const tierThread = typeof identity === "string" && ID.test(identity) ? identity : undefined;
  return {
    service_tier: tier,
    ...(started === undefined ? {} : { tier_observed_at: started.iso }),
    ...(tierThread === undefined ? {} : { tier_thread: tierThread }),
  };
}

const PRICE_KEYS: readonly string[] = [
  "uncached_input_tokens",
  "cached_input_tokens",
  "output_tokens",
];
const CACHE_WRITE_KEY = "cache_write_input_tokens";
const MAX_RATE = 2 ** 63 - 1;

function isValidRate(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= MAX_RATE;
}

function validPrices(value: unknown): value is ReadonlyMap<string, number> {
  if (!(value instanceof Map)) return false;
  if (!PRICE_KEYS.every((key) => value.has(key))) return false;
  let ok = true;
  value.forEach((rate, key) => {
    if (typeof key !== "string" || (!PRICE_KEYS.includes(key) && key !== CACHE_WRITE_KEY)) {
      ok = false;
      return;
    }
    if (!isValidRate(rate)) ok = false;
  });
  return ok;
}

function metricValue(usage: Obj, key: string): number | undefined {
  const entry = usage[key];
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return undefined;
  return metric((entry as Obj).value);
}

/** `_cost`: USD estimate from catalog `usage_usd_per_million`, or `undefined` if incomplete/invalid. */
function costOf(usage: Obj, prices: unknown): number | undefined {
  if (!validPrices(prices)) return undefined;
  const total = metricValue(usage, "input_tokens");
  const cached = metricValue(usage, "cached_input_tokens");
  if (total === undefined || cached === undefined || cached > total) return undefined;
  const keys = prices.has(CACHE_WRITE_KEY) ? [...PRICE_KEYS, CACHE_WRITE_KEY] : PRICE_KEYS;
  let usd = 0;
  for (const key of keys) {
    const rate = prices.get(key);
    if (rate === undefined) return undefined;
    const count = key === "uncached_input_tokens" ? total - cached : metricValue(usage, key);
    if (count === undefined) return undefined;
    usd += (count / 1_000_000) * rate;
  }
  if (!isValidRate(usd)) return undefined;
  return Math.abs(usd) < 1e20 ? Number(usd.toFixed(12)) : usd;
}

function costRepr(value: number): string {
  if (value === 0) return "0.0";
  const [mantissa = "", power = "0"] = value.toExponential().split("e");
  const digits = mantissa.replace(".", "");
  const exponent = Number(power);
  if (exponent < -4 || exponent >= 16) {
    const head = digits.length > 1 ? `${digits.slice(0, 1)}.${digits.slice(1)}` : digits;
    const shown = String(Math.abs(exponent)).padStart(2, "0");
    return `${head}e${exponent < 0 ? "-" : "+"}${shown}`;
  }
  if (exponent < 0) return `0.${"0".repeat(-exponent - 1)}${digits}`;
  const whole = digits.slice(0, exponent + 1).padEnd(exponent + 1, "0");
  return `${whole}.${digits.slice(exponent + 1) || "0"}`;
}

function buildUsage(seen: Observation, model: string | undefined, lookup: Lookup): Obj {
  const metrics = { ...seen.metrics };
  for (const [total = "", cached = ""] of [
    ["input_tokens", "cached_input_tokens"],
    ["context_input_tokens", "context_cached_input_tokens"],
  ])
    if ((metrics[cached] ?? 0) > (metrics[total] ?? Infinity)) metrics[cached] = undefined;
  const listed = model === undefined ? undefined : lookup(model);
  const window = metric(listed?.get("context_window"), 1);
  const usage: Obj = Object.fromEntries(METRICS.map((name) => [name, field(metrics[name])]));
  const seenWindow = seen.window ?? window;
  const from = seen.window === undefined ? "catalog" : "harness";
  usage.context_window =
    seenWindow === undefined ? field(seenWindow) : { ...field(seenWindow), source: from };
  const usd = costOf(usage, listed?.get("usage_usd_per_million"));
  usage.usd =
    usd === undefined
      ? field(undefined)
      : { value: JSON.rawJSON(costRepr(usd)), provenance: "estimated" };
  return usage;
}

const PRINTABLE_UNICODE = pythonRegex(String.raw`^[\p{L}\p{M}\p{N}\p{P}\p{S} ]+\Z`);

function threadKeyOf(value: unknown): string | undefined {
  if (typeof value !== "string" || value.trim() === "") return undefined;
  if (!PRINTABLE_UNICODE.test(value)) return undefined;
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function orchestratorFields(role: string, attr: ThreadAttr | undefined, identity: unknown): Obj {
  if (role !== "orchestrator") return {};
  const tk = threadKeyOf(identity);
  return {
    ...(tk === undefined ? {} : { thread_key: tk }),
    ...(attr?.repo === undefined || attr.repo === "" ? {} : { repo: attr.repo }),
  };
}

/** `_entry` for a session row: unattributed captures pass no `attr` and keep role unknown. */
function entryOf(
  source: Source,
  run: string,
  seen: Observation,
  lookup: Lookup,
  attr?: ThreadAttr,
  usedMapping = false,
  thread?: unknown,
): SessionRow {
  const role = attr?.role ?? "unknown";
  const ref = attr?.ref;
  const model = typeof seen.model === "string" && MODEL.test(seen.model) ? seen.model : undefined;
  const usage = buildUsage(seen, model, lookup);
  const tier = tierFields(seen, thread);
  const identity = thread !== undefined && thread !== "" ? thread : seen.thread;
  const orchestrator = orchestratorFields(role, attr, identity);
  const ended = stampOf(seen.ended);
  const key = createHash("sha256").update(`["${source}", "${run}"]`).digest("hex");
  const body = {
    event: "usage",
    run_key: key,
    source,
    role,
    usage,
    ...tier,
    ...orchestrator,
    ...(ref === undefined ? {} : { ref }),
    ...(model === undefined ? {} : { model }),
    ...(ended === undefined ? {} : { observed_at: ended.iso }),
    // `_native_usage_provider`: without configured providers the source names the only pool.
    ...(Object.hasOwn(tier, "service_tier") ? { provider: source } : {}),
  };
  return { key, body, usedMapping, isUnknown: role === "unknown" && ref === undefined };
}

/** `--sessions`, or Claude's own projects folder; forms Python spells differently defer. */
export function sessionsRoot(given: string | undefined, ctx: OpsContext): string {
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
  if (fs.statSync(path, { throwIfNoEntry: false })?.isDirectory() !== true)
    deferNow("only a manual single-run capture is decided without a sessions folder");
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

/** Every row the sessions under `root` hold, in capture order, and how many have no usable ID. */
export function sessionRows(capture: Capture): { rows: SessionRow[]; invalid: number } {
  const { source, root, limit, assets } = capture;
  const claude = source === "claude";
  const lookup = lookupIn(assets);
  const rows: SessionRow[] = [];
  let invalid = 0;
  for (const path of sessionFiles(root, claude ? "" : "rollout-")) {
    const read = rowsOf(readSession(path, limit));
    for (const seen of claude ? claudeRequests(read) : codexTurns(read)) {
      // A percent-encoded ID may still be valid to Python.
      if (!claude && seen.run?.includes("%") === true) deferNow("an encoded turn ID needs Python");
      if (seen.run === undefined || !RUN.test(seen.run)) invalid++;
      else rows.push(entryOf(source, seen.run, seen, lookup));
    }
  }
  return { rows, invalid };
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
): { rows: SessionRow[]; invalid: number } {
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
    let invalid = 0;
    for (const path of sessionFiles(root, claude ? "" : "rollout-")) {
      const read = rowsOf(readSession(path, limit));
      for (const seen of claude ? claudeRequests(read, record) : codexTurns(read, record)) {
        if (!claude && seen.run?.includes("%") === true)
          deferNow("an encoded turn ID needs Python");
        spool.write(seen);
      }
    }
    const effective =
      record !== undefined ? resolveInferredAliases(aliases, matches, occupied) : aliases;
    const rows: SessionRow[] = [];
    for (const line of spool.readLines()) {
      const seen = JSON.parse(line) as Observation;
      if (seen.run === undefined || !RUN.test(seen.run)) {
        invalid++;
        continue;
      }
      const { attr, usedMapping, alias } = resolveMappedAttr(
        source,
        seen,
        effective,
        nativeAttr,
        mappedAttr,
      );
      rows.push(entryOf(source, seen.run, seen, lookup, attr, usedMapping, alias));
    }
    return { rows, invalid };
  } finally {
    spool.close();
  }
}
