// Bulk `usage --from claude` capture (orch_usage.py `_claude_requests`, `_entry`). Sessions are only
// read; a partial capture, or anything the two languages could read differently, defers the run.
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { pythonRegex } from "../../parity/regex.ts";
import * as models from "../../reviewer-selection/entry.ts";
import { parseJson } from "../selection/io.ts";
import { deferNow } from "../selection/types.ts";
import { fromCwd, readIfPresent, textOf } from "./files.ts";
import { words, type OpsContext } from "./result.ts";

export type SessionRow = { key: string; body: Record<string, unknown> };
export type Capture = { root: string; limit: number; assets: string };
type Obj = Record<string, unknown>;
type Observation = {
  run: string | undefined;
  thread: unknown;
  ended: unknown;
  model: unknown;
  tier: unknown;
  metrics: Record<string, number | undefined>;
};

const CATALOG = new URL("../../../../skills/agent-orchestration/catalog.yaml", import.meta.url);
const METRICS = words(
  "input_tokens output_tokens cached_input_tokens cache_write_input_tokens duration_ms context_input_tokens context_cached_input_tokens",
);
const COUNTERS = words(
  "input_tokens cache_read_input_tokens cache_creation_input_tokens output_tokens",
);
const ASCII = pythonRegex(String.raw`^[\x20-\x7e]*\Z`);
const BLANK = pythonRegex(String.raw`^[\t\x0b\x0c ]*\Z`);
const ID = pythonRegex(String.raw`^[A-Za-z0-9._:-]{1,200}\Z`);
const MODEL = pythonRegex(String.raw`^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,199}\Z`);
const STAMP = pythonRegex(
  String.raw`^([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2})(\.[0-9]{3}(?:[0-9]{3})?)?(Z|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])\Z`,
);
/** The YAML reader folds `1234.0` into an integer, unlike Python: only `: 1234` on one line passes. */
const ODD_WINDOW = pythonRegex(
  String.raw`context_window(?!["']?[ \t]*:[ \t]*[0-9]+[ \t]*(?:[,}\]#\r\n]|\Z))`,
);

/** `_map`: a JSON object, or empty. `parseJson` wraps floats in an object, which is not one. */
function map(value: unknown): Obj {
  const plain = typeof value === "object" && value !== null && !Array.isArray(value);
  return plain && !Object.hasOwn(value, "\u0000float") ? (value as Obj) : {};
}

/** `_metric`: a non-negative integer; one a double cannot hold exactly stays in Python. */
function metric(value: unknown, min = 0): number | undefined {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min) return undefined;
  return value <= Number.MAX_SAFE_INTEGER ? value : deferNow("a counter needs Python integers");
}

/** `_stamp(value).isoformat()`; a naive or odd text defers. */
function stampOf(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const [, clock = "", fraction = "", zone = ""] =
    STAMP.exec(value) ?? deferNow("a timestamp needs Python");
  const seconds = Date.parse(`${clock}Z`);
  if (
    clock.startsWith("0000") ||
    Number.isNaN(seconds) ||
    !new Date(seconds).toISOString().startsWith(clock)
  )
    return deferNow("a timestamp needs Python");
  const micros = Number(fraction.slice(1).padEnd(6, "0"));
  const offset = zone === "Z" || zone === "-00:00" ? "+00:00" : zone;
  const tail = micros === 0 ? "" : `.${String(micros).padStart(6, "0")}`;
  return `${clock}${tail}${offset}`;
}

function rowsOf(bytes: Buffer): Obj[] {
  const text = textOf(bytes, bytes.length) ?? deferNow("a session file is not UTF-8");
  if (text.includes("\r")) return deferNow("a session file has carriage returns");
  return text
    .split("\n")
    .filter((line) => !BLANK.test(line))
    .map((line) => map(parseJson(line) ?? deferNow("an incomplete session file")));
}

/** `_claude_requests`: one observation per assistant request that carries usage. */
function claudeRequests(rows: Obj[]): Observation[] {
  const seen = new Set<string>();
  const out: Observation[] = [];
  for (const row of rows) {
    const message = map(row.message);
    if (row.type !== "assistant" || message.model === "<synthetic>") continue;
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
      thread: row.isSidechain === true ? row.agentId : row.sessionId,
      ended: row.timestamp,
      model: typeof model === "string" && !model.includes("/") ? model : undefined,
      tier: usage.speed,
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
    models.resolver(models.loadCatalog(fileURLToPath(CATALOG), assets, readLocal));
  return (model) => {
    resolve ??= load();
    return resolve(model, true, true)[0];
  };
}

const field = (value: number | undefined): Obj =>
  value === undefined ? { provenance: "unknown" } : { value, provenance: "observed" };

/** The `service_tier` keys of `_entry`, for an observation that names a tier. */
function tierFields(seen: Observation): Obj {
  if (typeof seen.tier !== "string") return {};
  if (!ASCII.test(seen.tier) || seen.tier.length > 200) return deferNow("a tier needs Python");
  const tier = seen.tier.trim();
  if (tier === "") return {};
  const thread = typeof seen.thread === "string" && ID.test(seen.thread) ? seen.thread : undefined;
  return { service_tier: tier, ...(thread === undefined ? {} : { tier_thread: thread }) };
}

/** `_entry` for an unattributed session row: quiet plans leave the role unknown and no ref. */
function entryOf(run: string, seen: Observation, lookup: Lookup): SessionRow {
  const metrics = { ...seen.metrics };
  for (const [total = "", cached = ""] of [
    ["input_tokens", "cached_input_tokens"],
    ["context_input_tokens", "context_cached_input_tokens"],
  ])
    if ((metrics[cached] ?? 0) > (metrics[total] ?? Infinity)) metrics[cached] = undefined;
  const model = typeof seen.model === "string" && MODEL.test(seen.model) ? seen.model : undefined;
  const listed = model === undefined ? undefined : lookup(model);
  if (listed?.has("usage_usd_per_million") === true) deferNow("a priced model needs Python");
  const window = metric(listed?.get("context_window"), 1);
  const usage: Obj = Object.fromEntries(METRICS.map((name) => [name, field(metrics[name])]));
  usage.context_window =
    window === undefined ? field(window) : { ...field(window), source: "catalog" };
  usage.usd = field(undefined);
  const tier = tierFields(seen);
  const ended = stampOf(seen.ended);
  const key = createHash("sha256").update(`["claude", "${run}"]`).digest("hex");
  const body = {
    event: "usage",
    run_key: key,
    source: "claude",
    role: "unknown",
    usage,
    ...tier,
    ...(model === undefined ? {} : { model }),
    ...(ended === undefined ? {} : { observed_at: ended }),
    // `_native_usage_provider`: without configured providers the source names the only pool.
    ...(Object.hasOwn(tier, "service_tier") ? { provider: "claude" } : {}),
  };
  return { key, body };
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
  } else if (root.startsWith("~") || root.endsWith("/") || root.split("/").includes(".."))
    deferNow("the sessions path form needs Python");
  const path = fromCwd(ctx.cwd, root);
  if (fs.statSync(path, { throwIfNoEntry: false })?.isDirectory() !== true)
    deferNow("only a manual single-run capture is decided without a sessions folder");
  return path;
}

/** `os.walk` order: a folder's files by name, then its folders; linked folders are not entered. */
function sessionFiles(folder: string): string[] {
  const files: string[] = [];
  const folders: string[] = [];
  for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
    if (!ASCII.test(entry.name)) deferNow("a session path needs Python");
    const path = join(folder, entry.name);
    if (entry.isDirectory()) folders.push(entry.name);
    else if (
      entry.isSymbolicLink() &&
      fs.statSync(path, { throwIfNoEntry: false })?.isDirectory() === true
    )
      continue;
    else if (entry.name.endsWith(".jsonl")) files.push(entry.name);
  }
  return [
    ...files.toSorted().map((name) => join(folder, name)),
    ...folders.toSorted().flatMap((name) => sessionFiles(join(folder, name))),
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
  const { root, limit, assets } = capture;
  const lookup = lookupIn(assets);
  const rows: SessionRow[] = [];
  let invalid = 0;
  for (const path of sessionFiles(root)) {
    for (const seen of claudeRequests(rowsOf(readSession(path, limit))))
      if (seen.run === undefined) invalid++;
      else rows.push(entryOf(seen.run, seen, lookup));
  }
  return { rows, invalid };
}
