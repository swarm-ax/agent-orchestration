// The fleet supervisor's plan index (#615): `<plans dir>/.supervision.index.json`, a derived cache
// that can be deleted at any time. Each tick lists the plans dir and lstats every plan file. It
// reads a file again only when its stamp (dev:ino:size:mtimeNs:ctimeNs) changed, when its mtime
// falls within 2 s of the index's `written_at` (a racy write the stamp may miss), or when it could
// not be read last time. A file whose SHA-256 still matches keeps its parse. Entries of deleted
// files are dropped. The index is replaced atomically (0600, O_EXCL temp file, rename) only when an
// entry changed or settled, so a quiet tick writes nothing. It is never read or written through a
// symlink, and reads stop at 64 MiB. A missing, corrupt, foreign (another version or other reader
// settings) or tampered index is rebuilt with one note. Unparsed and unreadable plans give the same
// note and `unparsed` slug on every tick as readPlans, so they always force the LLM fallback.
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { pythonRegex } from "../parity/regex.ts";
import type { PlanInput, PlanItemInput } from "./model.ts";
import {
  planBytes,
  planLabel,
  planSlugs,
  readPlan,
  readRegular,
  reservedItems,
  withReserved,
  type PlanFile,
} from "./plans.ts";
import { writeAtomic } from "./state.ts";
import { parseInstant } from "./text.ts";

const INDEX = ".supervision.index.json";
/** Bump when readPlan gives another result for the same bytes, so old indexes are rebuilt. */
const VERSION = 1;
const RACY_MS = 2000;
const MAX_INDEX_BYTES = 64 * 1024 * 1024;
const STAMP = pythonRegex(String.raw`^[0-9]+:[0-9]+:[0-9]+:[0-9]+:[0-9]+\Z`);
const HASH = pythonRegex(String.raw`^[0-9a-f]{64}\Z`);
const KINDS = new Set(["plan", "other", "unparsed"]);

interface Entry {
  stamp: string;
  /** SHA-256 of the bytes read, or null when the file could not be read (read again every tick). */
  hash: string | null;
  kind: "plan" | "other" | "unparsed";
  plan?: PlanInput;
  note?: string;
}

export interface IndexOptions {
  maxChars: number;
  home: string;
  /** Ignore the stored index and read every plan (`supervise --rebuild-index`). */
  rebuild?: boolean;
  /** false: never write the index (the digest reads without the supervisor turn). */
  write?: boolean;
  clock?: () => number;
}

export interface PlanIndex {
  plans: PlanInput[];
  notes: string[];
  unparsed: string[];
  /** The unparsed plans whose file could not be read at all. */
  unreadable: string[];
  /** Plan files read this tick. */
  read: number;
  /** Plan files parsed this tick; a read whose hash did not change keeps its parse. */
  parsed: number;
  written: boolean;
}

type Settings = { max_chars: number; home: string };
type Stored = { entries: Map<string, Entry>; writtenAt: number };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const strings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((entry) => typeof entry === "string");
const nullable = (value: unknown): value is string | null =>
  value === null || typeof value === "string";

function storedItem(item: unknown): PlanItemInput | undefined {
  if (!isRecord(item)) return undefined;
  const { id, state, needs, threads, thread_harnesses: tags, held, after, prIssue } = item;
  const valid = typeof id === "string" && typeof state === "string" && typeof needs === "boolean";
  if (!valid || typeof held !== "boolean" || !strings(threads)) return undefined;
  if (after !== undefined && !strings(after)) return undefined;
  if (prIssue !== undefined && typeof prIssue !== "string") return undefined;
  if (!isRecord(tags)) return undefined;
  const pairs = Object.entries(tags);
  if (!pairs.every((pair): pair is [string, string] => typeof pair[1] === "string"))
    return undefined;
  return {
    id,
    state,
    needs,
    threads,
    thread_harnesses: Object.fromEntries(pairs),
    held,
    ...(after === undefined ? {} : { after }),
    ...(prIssue === undefined ? {} : { prIssue }),
  };
}

function storedPlan(value: unknown, slug: string): PlanInput | undefined {
  if (!isRecord(value) || value.slug !== slug || !Array.isArray(value.items)) return undefined;
  const { owner, holds, repo, planHeld } = value;
  if (!nullable(owner) || !nullable(repo) || !strings(holds)) return undefined;
  if (planHeld !== undefined && typeof planHeld !== "boolean") return undefined;
  const items: PlanItemInput[] = [];
  for (const raw of value.items as unknown[]) {
    const item = storedItem(raw);
    if (item === undefined) return undefined;
    items.push(item);
  }
  return { slug, owner, holds, ...(planHeld === undefined ? {} : { planHeld }), items, repo };
}

/** True for a v1 plan entry written before `planHeld`/`after`/`prIssue` were stored. */
function lacksReadiness(entry: Entry | undefined): boolean {
  return entry !== undefined && entry.kind === "plan" && entry.plan?.planHeld === undefined;
}

function storedEntry(value: unknown, name: string): Entry | undefined {
  if (!isRecord(value)) return undefined;
  const { stamp, hash, kind, note } = value;
  const plan = value.plan === undefined ? undefined : storedPlan(value.plan, name.slice(0, -3));
  const valid =
    typeof stamp === "string" &&
    STAMP.test(stamp) &&
    (hash === null || (typeof hash === "string" && HASH.test(hash))) &&
    typeof kind === "string" &&
    KINDS.has(kind) &&
    (note === undefined ? kind !== "unparsed" : typeof note === "string" && kind === "unparsed") &&
    (value.plan === undefined ? kind !== "plan" : plan !== undefined && kind !== "other");
  if (!valid) return undefined;
  return entryOf(stamp, hash, {
    ...(plan === undefined ? {} : { plan }),
    ...(typeof note === "string" ? { note } : {}),
  });
}

/** The stored index, or why it must be rebuilt. */
function load(path: string, settings: Settings): Stored | { reason: string } {
  let read: ReturnType<typeof readRegular>;
  try {
    read = readRegular(path, MAX_INDEX_BYTES);
  } catch (error) {
    const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
    return { reason: missing ? "it did not exist" : "it could not be read; restore access to it" };
  }
  if ("skip" in read)
    return {
      reason: `it is not a regular file or is larger than ${MAX_INDEX_BYTES} bytes; remove it`,
    };
  let data: unknown;
  try {
    data = JSON.parse(read.bytes.toString("utf8"));
  } catch {
    data = undefined;
  }
  if (!isRecord(data)) return { reason: "it is not valid JSON" };
  if (data.v !== VERSION) return { reason: "it has another version" };
  const writtenAt = parseInstant(data.written_at);
  if (writtenAt === undefined || !isRecord(data.entries))
    return { reason: "it has an invalid header" };
  if (JSON.stringify(data.for) !== JSON.stringify(settings))
    return { reason: "it was written for other reader settings" };
  const entries = new Map<string, Entry>();
  for (const [name, value] of Object.entries(data.entries)) {
    const entry = storedEntry(value, name);
    if (entry === undefined) return { reason: "it holds an invalid entry" };
    entries.set(name, entry);
  }
  return { entries, writtenAt: writtenAt.micros / 1000 };
}

function entryOf(stamp: string, hash: string | null, file: PlanFile): Entry {
  const kind = file.note !== undefined ? "unparsed" : file.plan !== undefined ? "plan" : "other";
  const entry: Entry = { stamp, hash, kind };
  if (file.plan !== undefined) entry.plan = file.plan;
  if (file.note !== undefined) entry.note = file.note;
  return entry;
}

function readEntry(
  path: string,
  slug: string,
  stamp: string,
  old: Entry | undefined,
  options: IndexOptions,
  result: PlanIndex,
): Entry {
  const file = planLabel(path, options.home);
  result.read += 1;
  const got = planBytes(path, file);
  if (!("bytes" in got)) return entryOf(stamp, null, got);
  const hash = createHash("sha256").update(got.bytes).digest("hex");
  if (old !== undefined && old.hash === hash && !lacksReadiness(old)) return { ...old, stamp };
  result.parsed += 1;
  return entryOf(stamp, hash, readPlan(got.bytes, slug, options.maxChars, file));
}

interface Tick {
  stored: Stored;
  now: number;
  options: IndexOptions;
  result: PlanIndex;
}

/** One plan file's entry, and whether the index must be written for it; undefined once deleted. */
function scan(
  dir: string,
  slug: string,
  tick: Tick,
): { entry: Entry; changed: boolean } | undefined {
  const path = join(dir, `${slug}.md`);
  const old = tick.stored.entries.get(`${slug}.md`);
  let stamp = "0:0:0:0:0";
  let mtime = tick.now;
  try {
    const info = lstatSync(path, { bigint: true });
    stamp = `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
    mtime = Number(info.mtimeNs / 1_000_000n);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
  }
  const racy = mtime + RACY_MS > tick.stored.writtenAt;
  if (
    old !== undefined &&
    old.stamp === stamp &&
    old.hash !== null &&
    !racy &&
    !lacksReadiness(old)
  )
    return { entry: old, changed: false };
  const entry = readEntry(path, slug, stamp, old, tick.options, tick.result);
  const settled = racy && mtime + RACY_MS <= tick.now;
  const same = old !== undefined && JSON.stringify(entry) === JSON.stringify(old);
  return { entry, changed: !same || settled };
}

function save(
  path: string,
  label: string,
  tick: Tick,
  settings: Settings,
  entries: Map<string, Entry>,
): void {
  const index = { v: VERSION, written_at: new Date(tick.now).toISOString(), for: settings };
  const text = JSON.stringify({ ...index, entries: Object.fromEntries(entries) }) + "\n";
  if (Buffer.byteLength(text) > MAX_INDEX_BYTES) {
    tick.result.notes.push(
      `the plan index ${label} would pass ${MAX_INDEX_BYTES} bytes; move old briefs out of the plans dir`,
    );
    return;
  }
  try {
    writeAtomic(path, text);
    tick.result.written = true;
  } catch {
    tick.result.notes.push(
      `could not write the plan index ${label}; make it a regular file in a writable plans dir`,
    );
  }
}

/**
 * The plans of `dir` as readPlans reads them, plus each plan's repository, reading only the plan
 * files that changed since the stored index. Throws when the plans dir cannot be listed.
 */
export function indexPlans(dir: string, options: IndexOptions): PlanIndex {
  const path = join(dir, INDEX);
  const label = planLabel(path, options.home);
  const settings = { max_chars: options.maxChars, home: options.home };
  const result: PlanIndex = {
    plans: [],
    notes: [],
    unparsed: [],
    unreadable: [],
    read: 0,
    parsed: 0,
    written: false,
  };
  const loaded = options.rebuild === true ? { reason: "" } : load(path, settings);
  const missing =
    options.write === false && "reason" in loaded && loaded.reason === "it did not exist";
  if ("reason" in loaded && loaded.reason !== "" && !missing)
    result.notes.push(`rebuilt the plan index ${label}: ${loaded.reason}`);
  const stored = "reason" in loaded ? { entries: new Map<string, Entry>(), writtenAt: 0 } : loaded;
  const tick: Tick = { stored, now: (options.clock ?? Date.now)(), options, result };
  const entries = new Map<string, Entry>();
  let dirty = "reason" in loaded;
  for (const slug of planSlugs(readdirSync(dir))) {
    const found = scan(dir, slug, tick);
    if (found === undefined) continue;
    entries.set(`${slug}.md`, found.entry);
    dirty ||= found.changed;
    if (found.entry.plan !== undefined)
      result.plans.push(withReserved(found.entry.plan, reservedItems(join(dir, `${slug}.md`))));
    if (found.entry.note === undefined) continue;
    result.unparsed.push(slug);
    if (found.entry.hash === null) result.unreadable.push(slug);
    result.notes.push(found.entry.note);
  }
  const stale = dirty || entries.size !== stored.entries.size;
  if (stale && options.write !== false) save(path, label, tick, settings, entries);
  return result;
}
