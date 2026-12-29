import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import { pythonRegex } from "../../parity/regex.ts";
import { markWrite } from "../../slice-router/wrote.ts";
import { archivesOf, suffixesOf } from "../ledger/reader.ts";
import {
  LEDGER_LOCK,
  needsCreateCheck,
  prepareHostId,
  prepareLedgerDir,
  replaceHostMarker,
  resolveLedgerDir,
  ROTATE_BYTES,
  withLedgerLock,
} from "../ledger/store.ts";
import { parseJson, parsePolicyJsonObject } from "../selection/io.ts";
import { deferNow } from "../selection/types.ts";
import { readRegularFile, skillFile, textOf } from "./files.ts";

export { rowLine } from "../ledger/store.ts";

type Env = Readonly<Record<string, string | undefined>>;

const {
  O_APPEND,
  O_CREAT,
  O_DIRECTORY,
  O_EXCL,
  O_NOFOLLOW,
  O_NONBLOCK,
  O_RDONLY,
  O_RDWR,
  O_WRONLY,
} = fs.constants;
export const MAPPED_USAGE_SPOOL_BYTES = 16 * 1024 * 1024;
const SPOOL_READ_CHUNK = 64 * 1024;
const MAX_BYTES = 1 << 20;
export const MAX_ROWS = 10_000;
const PARTIAL = "the ledger ends in a partial row";
const utf8 = new TextDecoder("utf-8", { fatal: true });
const VERSION = pythonRegex(String.raw`^ {2}version: *"([0-9]+\.[0-9]+\.[0-9]+)"\s*\Z`);

/** A failure after the first byte was attempted: the row may exist, so it never becomes a defer. */
export class UsageWriteFailed extends Error {}

const errno = (error: unknown): string | undefined => (error as NodeJS.ErrnoException).code;

function closeQuietly(fd: number): void {
  try {
    fs.closeSync(fd);
  } catch {
    // The descriptor is gone either way; a row that was written is already on disk.
  }
}

/** One open decides everything: a link, FIFO, device or directory defers; only ENOENT is absent. */
function openPlain(path: string, flags: number, mode = 0): number | undefined {
  let fd: number;
  try {
    fd = fs.openSync(path, flags | O_NOFOLLOW | O_NONBLOCK, mode);
  } catch (error) {
    return errno(error) === "ENOENT"
      ? undefined
      : deferNow("a ledger path is a link or unreadable");
  }
  let plain = false;
  try {
    const info = fs.fstatSync(fd);
    if (!info.isFile()) return deferNow("a ledger path is not a plain file");
    if (flags === (O_WRONLY | O_APPEND) && needsCreateCheck(path, info.uid))
      deferNow("ledger needs Python create check");
    plain = true;
  } finally {
    if (!plain) closeQuietly(fd);
  }
  return fd;
}

/** The bytes of a plain file, `undefined` when it is absent; anything else defers. */
export function readPlain(path: string, max = MAX_BYTES): Buffer | undefined {
  const fd = openPlain(path, O_RDONLY);
  if (fd === undefined) return undefined;
  try {
    const buffer = Buffer.alloc(max + 1);
    let size = 0;
    for (let count = 1; count > 0 && size <= max; size += count)
      count = fs.readSync(fd, buffer, size, max + 1 - size, null);
    return size > max ? deferNow("a file is too large to read here") : buffer.subarray(0, size);
  } finally {
    closeQuietly(fd);
  }
}

/** `os.getcwd()`: the physical working directory, which `abspath` and `realpath` start from. */
export function physical(path: string): string {
  try {
    return fs.realpathSync(path);
  } catch {
    return deferNow("the working directory is unreadable");
  }
}

/** `installed_skill_version`: the `version` line of the SKILL.md front matter of the installed skill. */
export function skillVersion(env?: Readonly<Record<string, string | undefined>>): string {
  let text = "";
  try {
    text = utf8.decode(readRegularFile(skillFile("SKILL.md", env)));
  } catch {
    return "unknown";
  }
  const [first, ...lines] = text.split(pythonRegex(String.raw`\r\n?|\n`));
  for (const line of first?.trim() === "---" ? lines : []) {
    if (line.trim() === "---") break;
    const found = VERSION.exec(line)?.[1];
    if (found !== undefined) return found;
  }
  return "unknown";
}

/** `os.listdir(plans)`: absent is quiet; a plan or snapshot file would attribute threads. */
export function requireQuietPlans(dir: string, attributes = true): void {
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir);
  } catch (error) {
    if (errno(error) !== "ENOENT") deferNow("the plans directory is unreadable");
  }
  const plan = (name: string): boolean =>
    (name.endsWith(".md") && !name.endsWith(".log.md")) || name.endsWith(".threads.json");
  if (attributes && names.some(plan)) deferNow("plan files attribute threads");
}

// Python opens active and archived ledgers in universal newline mode.
// Keep the original byte length for rotation and the final LF check for partial writes.
function ledgerLines(text: string): string[] {
  return text.split(pythonRegex(String.raw`\r\n?|\n`));
}

/** The ledger path Python's store uses (`realpath`), when the directory holds no other layout. */
type Target = { real: string; locked: boolean; missing: boolean; archives: string[] };

function resolveLedger(ledger: string): Target {
  const name = basename(ledger);
  if (name === "" || name === "." || name === "..") return deferNow("ledger name needs Python");
  let folder = "";
  let missing = false;
  try {
    const found = resolveLedgerDir(dirname(ledger));
    folder = found.realDir;
    missing = found.missing;
  } catch {
    return deferNow("the ledger directory is missing or unreadable");
  }
  const real = join(folder, name);
  if (missing) return { real, locked: false, missing: true, archives: [] };
  const suffixes = suffixesOf(real);
  const archives = archivesOf(real);
  const allowed = [
    ".lock",
    LEDGER_LOCK,
    LEDGER_LOCK + "-journal",
    ".usage.jsonl.lock",
    ".usage.jsonl" + LEDGER_LOCK,
    ".usage.jsonl" + LEDGER_LOCK + "-journal",
    ".gates.json",
    ".receipts",
    ...archives.map((path) => path.slice(real.length)),
  ];
  if (suffixes.some((entry) => !allowed.includes(entry)))
    deferNow("split, ordered or rotated ledger");
  return { real, locked: suffixes.includes(LEDGER_LOCK), missing: false, archives };
}

/** Read archives a block at a time, retaining only an unfinished line across reads.
 * Keep CRLF together even when the buffer ends at CR. */
function* archiveLines(archives: readonly string[]): Generator<string> {
  if (!archives.length) return;
  const block = Buffer.alloc(SPOOL_READ_CHUNK);
  for (const archive of archives) {
    const fd = openPlain(archive, O_RDONLY) ?? deferNow("archive disappeared");
    try {
      const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
      let pending = "";
      for (;;) {
        const size = fs.readSync(fd, block, 0, block.length, null);
        if (!size) break;
        const text = decoder.decode(block.subarray(0, size), { stream: true });
        const cut = text.lastIndexOf("\n") + 1;
        if (cut === 0) {
          pending += text;
          continue;
        }
        yield* ledgerLines(pending + text.slice(0, cut)).slice(0, -1);
        pending = text.slice(cut);
      }
      // Unlike the writable stream, an archive can end with an unterminated line.
      pending += decoder.decode();
      if (pending) yield* ledgerLines(pending);
    } finally {
      closeQuietly(fd);
    }
  }
}

function writeAll(fd: number, text: string): void {
  const bytes = Buffer.from(text, "utf8");
  for (let done = 0; done < bytes.length;) {
    const count = fs.writeSync(fd, bytes, done, bytes.length - done);
    if (count <= 0) throw Object.assign(new Error("short write"), { code: "short write" });
    done += count;
  }
}

/** The row goes in with one append; from the first write on every failure is final and loud. */
function appendRow(path: string, makeLine: () => string, fresh: boolean): void {
  const flags = O_WRONLY | O_APPEND;
  let fd = openPlain(path, flags);
  if (fd === undefined) {
    markWrite(path);
    fd = openPlain(path, flags | O_CREAT, 0o666) ?? deferNow("directory vanished");
  }
  try {
    markWrite(path);
    writeAll(fd, makeLine());
    fs.fsyncSync(fd);
    if (fresh) {
      const folder = fs.openSync(dirname(path), O_RDONLY | O_DIRECTORY);
      try {
        fs.fsyncSync(folder);
      } finally {
        closeQuietly(folder);
      }
    }
  } catch (error) {
    throw new UsageWriteFailed(errno(error) ?? "unknown");
  } finally {
    closeQuietly(fd);
  }
}

/** Single captures count archived and active usage against the same cap as bulk imports. */
export function appendUsage(
  ledger: string,
  env: Env,
  key: string,
  line: (host: string) => string,
  limit = MAX_ROWS,
): BulkStats {
  return appendBulk(ledger, env, [{ key, line }], limit, "bulk");
}

const strictText = new TextDecoder("utf-8", { fatal: true });
const RUN_ID = pythonRegex(String.raw`^[A-Za-z0-9._:-]{1,200}\Z`);
const SNAPSHOT_STATES = new Set([
  "queued",
  "running",
  "waiting",
  "idle",
  "held",
  "quota",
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
const SNAPSHOT_ROLES = new Set(["implementer", "reviewer", "orchestrator"]);
const STALL_WAIT_KINDS = new Set(["command", "approval", "provider-reset"]);
const SUSPICIOUS_REPO = pythonRegex(
  String.raw`[/\\]|^\.|^t3-[a-f0-9]{6,}$|^wt(?:-|$)|-[a-f0-9]{8,}$`,
  "i",
);
const WORK_TYPE = pythonRegex(String.raw`^[a-z][a-z0-9_-]*\Z`);
const SIGNAL_NAME = pythonRegex(String.raw`^[\w.-]+\Z`);
export type ThreadAttr = { role: string; ref: string | undefined; repo: string | undefined };
export type AttrFn = (thread: unknown) => ThreadAttr;

function isPlainObj(value: unknown): value is Record<string, unknown> {
  const plain = typeof value === "object" && value !== null && !Array.isArray(value);
  return plain && !Object.hasOwn(value, "\u0000float");
}

function objOf(value: unknown): Record<string, unknown> {
  return isPlainObj(value) ? value : {};
}

const NON_WHITESPACE = pythonRegex(String.raw`\S`);

function isNonBlankString(value: unknown): value is string {
  return typeof value === "string" && NON_WHITESPACE.test(value);
}

function isValidSnapshotThread(thread: unknown): thread is Record<string, unknown> {
  if (!isPlainObj(thread)) return false;
  const { id, ref, state, role } = thread;
  if (!isNonBlankString(id) || !isNonBlankString(ref) || !isNonBlankString(state)) return false;
  if (!SNAPSHOT_STATES.has(state) || typeof role !== "string" || !SNAPSHOT_ROLES.has(role))
    return false;
  if (
    Object.hasOwn(thread, "work_type") &&
    (typeof thread.work_type !== "string" || !WORK_TYPE.test(thread.work_type))
  )
    return false;
  if (
    Object.hasOwn(thread, "wait_kind") &&
    (typeof thread.wait_kind !== "string" || !STALL_WAIT_KINDS.has(thread.wait_kind))
  )
    return false;
  for (const key of ["notifies", "pending_work"])
    if (Object.hasOwn(thread, key) && typeof thread[key] !== "boolean") return false;
  return true;
}

const WINDOW_DATE_ONLY = pythonRegex(String.raw`^[0-9]{4}-[0-9]{2}-[0-9]{2}\Z`);
const ISO_DATE_PREFIX = pythonRegex(String.raw`^[0-9]{4}(?:-|W|[0-9]{4})`);
const WINDOW_STAMP = pythonRegex(
  String.raw`^([0-9]{4}-[0-9]{2}-[0-9]{2})[T ]([0-9]{2}:[0-9]{2}:[0-9]{2})(?:\.([0-9]{1,6}))?(Z|[+-](?:[01][0-9]|2[0-3])(?::?[0-5][0-9])?)?\Z`,
);

function parseExtraWindowStamp(value: string): WindowInstant | undefined {
  if (WINDOW_DATE_ONLY.test(value)) return undefined;
  const match = WINDOW_STAMP.exec(value);
  if (match === null) {
    if (ISO_DATE_PREFIX.test(value)) return deferNow("a timestamp needs Python");
    return undefined;
  }
  const [, date = "", time = "", fraction = "", zone] = match;
  if (zone === undefined) return undefined;
  if (time.startsWith("24:")) return deferNow("a timestamp needs Python");
  const clock = `${date}T${time}`;
  const utc = Date.parse(`${clock}Z`);
  if (
    date.startsWith("0000") ||
    Number.isNaN(utc) ||
    !new Date(utc).toISOString().startsWith(clock)
  )
    return undefined;
  const offset =
    zone === "Z" || zone === "-00:00"
      ? "+00:00"
      : zone.length === 3
        ? `${zone}:00`
        : zone.length === 5
          ? `${zone.slice(0, 3)}:${zone.slice(3)}`
          : zone;
  const micros = Number(fraction.padEnd(6, "0"));
  const tail = micros === 0 ? "" : `.${String(micros).padStart(6, "0")}`;
  return { iso: `${clock}${tail}${offset}`, ms: Date.parse(`${clock}${offset}`), micros };
}

function validateSnapshotData(parsed: Record<string, unknown>):
  | {
      repo: string;
      threads: Record<string, unknown>[];
    }
  | undefined {
  const { repo, threads } = parsed;
  if (
    typeof repo !== "string" ||
    repo === "" ||
    repo === "unknown" ||
    SUSPICIOUS_REPO.test(repo) ||
    !Array.isArray(threads)
  )
    return undefined;
  const ids = new Set<string>();
  const valid: Record<string, unknown>[] = [];
  for (const item of threads) {
    if (!isValidSnapshotThread(item)) return undefined;
    const tid = item.id as string;
    if (ids.has(tid)) return undefined;
    ids.add(tid);
    valid.push(item);
  }
  if (Object.hasOwn(parsed, "owner_thread")) {
    const owner = parsed.owner_thread;
    if (Array.isArray(owner) || isPlainObj(owner)) return deferNow("snapshot needs Python");
    if (typeof owner !== "string" || !ids.has(owner)) return undefined;
  }
  if (
    Object.hasOwn(parsed, "signals") &&
    (!Array.isArray(parsed.signals) ||
      !parsed.signals.every((name) => typeof name === "string" && SIGNAL_NAME.test(name)))
  )
    return undefined;
  return { repo, threads: valid };
}

export const orchScriptPath = (): string => skillFile("scripts/orch");

export type WindowInstant = { iso: string; ms: number; micros: number };
export type StampParser = (value: unknown) => WindowInstant | undefined;

export type SessionWindow = {
  id: string;
  thread: string;
  cwd: string;
  model: string;
  start: WindowInstant;
  end: WindowInstant;
};

export type MapFromEvidence = {
  explicit: Map<string, Set<string>>;
  windowsByThread: Map<string, SessionWindow[]>;
  windowsByKey: Map<string, SessionWindow[]>;
};

const WINDOWS_ABS = pythonRegex(String.raw`^(?:[A-Za-z]:[/\\]|[/\\]{2}[^/\\]+[/\\]+[^/\\]+)`);

function isAbsolutePath(cwd: string): boolean {
  return cwd.startsWith("/") || WINDOWS_ABS.test(cwd);
}

export function stampBeforeOrEq(left: WindowInstant, right: WindowInstant): boolean {
  return left.ms < right.ms || (left.ms === right.ms && left.micros <= right.micros);
}

export function stampInWindow(window: SessionWindow, stamp: WindowInstant): boolean {
  return stampBeforeOrEq(window.start, stamp) && stampBeforeOrEq(stamp, window.end);
}

function parseWindowStamp(value: unknown, parseStamp: StampParser): WindowInstant | undefined {
  if (typeof value !== "string" || value === "") return undefined;
  return parseStamp(value) ?? parseExtraWindowStamp(value);
}

function makeSessionWindow(
  thread: string,
  cwd: string,
  model: unknown,
  started: unknown,
  ended: unknown,
  parseStamp: StampParser,
): SessionWindow | undefined {
  if (typeof model !== "string" || model === "") return undefined;
  const start = parseWindowStamp(started, parseStamp);
  const end = parseWindowStamp(ended, parseStamp);
  if (start === undefined || end === undefined || !stampBeforeOrEq(start, end)) return undefined;
  const id = JSON.stringify([thread, cwd, model, start.iso, end.iso]);
  return { id, thread, cwd, model, start, end };
}

function recordNodeWindows(
  tid: string,
  node: Record<string, unknown>,
  thread: Record<string, unknown>,
  runsMap: Map<string, Map<string, SessionWindow>>,
  broadMap: Map<string, Map<string, SessionWindow>>,
  parseStamp: StampParser,
): void {
  const cwd = thread.worktreePath;
  const runs = node.recentRuns;
  const bounded = Array.isArray(runs);
  if (typeof cwd !== "string" || cwd === "" || !isAbsolutePath(cwd)) {
    if (bounded && !runsMap.has(tid)) runsMap.set(tid, new Map<string, SessionWindow>());
    return;
  }
  if (bounded) {
    const list = runsMap.get(tid) ?? new Map<string, SessionWindow>();
    runsMap.set(tid, list);
    for (const rawRun of runs) {
      const run = objOf(rawRun);
      const model =
        typeof run.executedModel === "string" && run.executedModel !== ""
          ? run.executedModel
          : run.model;
      const win = makeSessionWindow(tid, cwd, model, run.startedAt, run.completedAt, parseStamp);
      if (win !== undefined) list.set(win.id, win);
    }
    return;
  }
  const win = makeSessionWindow(
    tid,
    cwd,
    thread.model,
    thread.createdAt,
    thread.updatedAt,
    parseStamp,
  );
  if (win !== undefined) {
    const list = broadMap.get(tid) ?? new Map<string, SessionWindow>();
    broadMap.set(tid, list);
    list.set(win.id, win);
  }
}

function collectFileEvidence(
  threads: readonly unknown[],
  explicit: Map<string, Set<string>>,
  runsMap: Map<string, Map<string, SessionWindow>>,
  broadMap: Map<string, Map<string, SessionWindow>>,
  parseStamp: StampParser,
): void {
  for (const item of threads) {
    const node = objOf(item);
    const thread = Object.hasOwn(node, "thread") ? objOf(node.thread) : node;
    const tid = thread.threadId;
    if (typeof tid !== "string" || tid === "") continue;
    const providerId = thread.providerThreadId;
    if (typeof providerId === "string" && RUN_ID.test(providerId)) {
      addAttr(explicit, providerId, tid);
    }
    recordNodeWindows(tid, node, thread, runsMap, broadMap, parseStamp);
  }
}

function buildMapFromEvidence(
  explicit: Map<string, Set<string>>,
  runsMap: Map<string, Map<string, SessionWindow>>,
  broadMap: Map<string, Map<string, SessionWindow>>,
): MapFromEvidence {
  const windowsByThread = new Map<string, SessionWindow[]>();
  const windowsByKey = new Map<string, SessionWindow[]>();
  const allThreads = new Set<string>([...runsMap.keys(), ...broadMap.keys()]);
  for (const tid of allThreads) {
    const chosen = runsMap.get(tid) ?? broadMap.get(tid);
    const windows = chosen === undefined ? [] : [...chosen.values()];
    windowsByThread.set(tid, windows);
    for (const win of windows) {
      const key = JSON.stringify([win.cwd, win.model]);
      const bucket = windowsByKey.get(key) ?? [];
      if (!bucket.some((item) => item.id === win.id)) bucket.push(win);
      windowsByKey.set(key, bucket);
    }
  }
  return { explicit, windowsByThread, windowsByKey };
}

const MAP_JSON_TOKEN = pythonRegex(String.raw`"(?:[^"\\]|\\.)*"|-?Infinity|NaN`, "gs");

function parseMapJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    // Evidence only consumes strings, arrays and objects. Python's extra float tokens carry no evidence.
    return JSON.parse(
      text.replace(MAP_JSON_TOKEN, (token) => (token.startsWith('"') ? token : "null")),
    );
  }
}

function readMapFromNodes(cwd: string, target: string, limit: number): unknown[] {
  const odd =
    target === "" ||
    target.startsWith("~") ||
    target.endsWith("/") ||
    target.split("/").includes("..");
  if (odd) deferNow("--map-from path needs Python");
  const bytes = readPlain(target.startsWith("/") ? target : join(cwd, target), limit);
  if (bytes === undefined) deferNow("--map-from file is missing");
  let parsed: unknown;
  try {
    parsed = parseMapJson(strictText.decode(bytes));
  } catch {
    deferNow("--map-from JSON needs Python");
  }
  const root = objOf(parsed);
  const payload = objOf(Object.hasOwn(root, "structuredContent") ? root.structuredContent : root);
  return Array.isArray(payload.threads)
    ? payload.threads
    : isPlainObj(payload.thread)
      ? [payload]
      : deferNow("--map-from evidence needs Python");
}

/** Loads explicit `providerThreadId -> Set<threadId>` mappings and timestamped window evidence. */
export function loadMapFrom(
  cwd: string,
  args: readonly string[],
  limit: number,
  parseStamp: StampParser,
): MapFromEvidence {
  if (args.length < 2 || args[0] !== "t3") deferNow("--map-from needs Python");
  const explicit = new Map<string, Set<string>>();
  const runsMap = new Map<string, Map<string, SessionWindow>>();
  const broadMap = new Map<string, Map<string, SessionWindow>>();
  for (const target of args.slice(1)) {
    const nodes = readMapFromNodes(cwd, target, limit);
    collectFileEvidence(nodes, explicit, runsMap, broadMap, parseStamp);
  }
  return buildMapFromEvidence(explicit, runsMap, broadMap);
}

function addAttr(store: Map<string, Set<string>>, key: string, value: string): void {
  const set = store.get(key) ?? new Set<string>();
  set.add(value);
  store.set(key, set);
}

function singleOf(store: Map<string, Set<string>>, key: string): string | undefined {
  const set = store.get(key);
  return set?.size === 1 ? [...set][0] : undefined;
}

function buildSnapshotAttr(
  snapshots: readonly { repo: string; threads: Record<string, unknown>[] }[],
  defaultHarness: string,
  cleanRef: (ref: string) => string,
): AttrFn {
  const roles = new Map<string, Set<string>>();
  const refs = new Map<string, Set<string>>();
  const repos = new Map<string, Set<string>>();
  for (const snapshot of snapshots) {
    for (const thread of snapshot.threads) {
      const tid = thread.id;
      const ref = thread.ref;
      const role = thread.role;
      const harness = typeof thread.harness === "string" ? thread.harness : defaultHarness;
      if (harness !== defaultHarness) continue;
      if (typeof tid !== "string" || typeof ref !== "string" || typeof role !== "string") continue;
      addAttr(roles, tid, role);
      addAttr(refs, tid, cleanRef(ref));
      addAttr(repos, tid, snapshot.repo);
    }
  }
  return (thread: unknown): ThreadAttr => {
    if (typeof thread !== "string") return { role: "unknown", ref: undefined, repo: undefined };
    return {
      role: singleOf(roles, thread) ?? "unknown",
      ref: singleOf(refs, thread),
      repo: singleOf(repos, thread),
    };
  };
}

/** Reads `*.threads.json` attribution for `--map-from`; `*.md` plans defer to Python. */
export function loadSnapshotAttribution(
  dir: string,
  source: string,
  cleanRef: (ref: string) => string,
): { native: AttrFn; mapped: AttrFn } {
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir).toSorted();
  } catch (error) {
    if (errno(error) !== "ENOENT") deferNow("the plans directory is unreadable");
  }
  const snapshots: { repo: string; threads: Record<string, unknown>[] }[] = [];
  for (const name of names) {
    if (name.endsWith(".md") && !name.endsWith(".log.md")) deferNow("plan files attribute threads");
    if (!name.endsWith(".threads.json")) continue;
    const bytes = readPlain(join(dir, name));
    if (bytes === undefined) continue;
    let decoded = "";
    try {
      decoded = strictText.decode(bytes);
    } catch {
      continue;
    }
    const raw = parseJson(decoded);
    if (raw === undefined) continue;
    const valid = validateSnapshotData(objOf(raw));
    if (valid !== undefined) snapshots.push(valid);
  }
  return {
    native: buildSnapshotAttr(snapshots, source, cleanRef),
    mapped: buildSnapshotAttr(snapshots, "t3", cleanRef),
  };
}

export class MappedUsageSpool {
  private readonly maxBytes: number;
  private lines: string[] = [];
  private bufferedBytes = 0;
  private spillDir: string | undefined;
  private spillFd: number | undefined;

  constructor(maxBytes = MAPPED_USAGE_SPOOL_BYTES) {
    this.maxBytes = maxBytes;
  }

  get spilled(): boolean {
    return this.spillFd !== undefined;
  }

  write(observation: unknown): void {
    const line = JSON.stringify(observation) + "\n";
    const bytes = Buffer.byteLength(line, "utf8");
    if (this.spillFd === undefined && this.bufferedBytes + bytes > this.maxBytes) this.spill();
    if (this.spillFd !== undefined) {
      writeAll(this.spillFd, line);
      return;
    }
    this.lines.push(line);
    this.bufferedBytes += bytes;
  }

  private spill(): void {
    // Assign spillDir right after mkdtempSync so close() removes it even if openSync throws.
    // Do not call markWrite: a private temp spool is not a ledger write and must preserve Python fallback.
    const dir = fs.mkdtempSync(join(tmpdir(), "orch-usage-spool-"));
    this.spillDir = dir;
    const fd = fs.openSync(join(dir, "observations.jsonl"), O_RDWR | O_CREAT | O_EXCL, 0o600);
    this.spillFd = fd;
    for (const line of this.lines) writeAll(fd, line);
    this.lines = [];
    this.bufferedBytes = 0;
  }

  *readLines(): Generator<string> {
    if (this.spillFd === undefined) {
      for (const line of this.lines) yield line;
      return;
    }
    const fd = this.spillFd;
    const chunk = Buffer.allocUnsafe(SPOOL_READ_CHUNK);
    let offset = 0;
    let carry: Buffer = Buffer.alloc(0);
    for (;;) {
      const read = fs.readSync(fd, chunk, 0, chunk.length, offset);
      if (read === 0) break;
      offset += read;
      const buf =
        carry.length === 0
          ? chunk.subarray(0, read)
          : Buffer.concat([carry, chunk.subarray(0, read)]);
      let start = 0;
      for (;;) {
        const nl = buf.indexOf(0x0a, start);
        if (nl < 0) break;
        yield buf.toString("utf8", start, nl + 1);
        start = nl + 1;
      }
      carry = start < buf.length ? Buffer.from(buf.subarray(start)) : Buffer.alloc(0);
    }
    if (carry.length > 0) yield carry.toString("utf8");
  }

  close(): void {
    const fd = this.spillFd;
    this.spillFd = undefined;
    if (fd !== undefined) closeQuietly(fd);
    const dir = this.spillDir;
    this.spillDir = undefined;
    if (dir !== undefined) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup of private temporary spool directory.
      }
    }
    this.lines = [];
    this.bufferedBytes = 0;
  }
}

export type BulkRow = {
  key: string;
  usedMapping?: boolean | undefined;
  isUnknown?: boolean | undefined;
  line: (host: string) => string;
};
export type BulkStats = {
  added: number;
  alreadyRecorded: number;
  inputDuplicates: number;
  matched: number;
  unknown: number;
  overLimit?: true;
};
type BatchMode = "bulk" | "defer";
type Batch = { added: string[]; existingSize: number; stats: BulkStats };

function checkBatchSize(bytes: number): void {
  if (bytes >= ROTATE_BYTES) deferNow("the capture would rotate the ledger");
}

/** _decode_lines(strict=True, validate=False) skips malformed and non-object rows.
 * Only the event and run key matter. Use Python JSON semantics for its extra float
 * tokens and for long numbers whose integer digit limit JSON.parse cannot enforce. */
function usageRow(line: string): Record<string, unknown> | undefined {
  if (line.length > 4300) {
    for (const [digits] of line.matchAll(DIGITS)) {
      if (digits.length > 4300) return exactUsageRow(line);
    }
  }
  try {
    const row: unknown = JSON.parse(line);
    if (typeof row === "object" && row !== null && !Array.isArray(row))
      return row as Record<string, unknown>;
  } catch {
    if (line.includes("NaN") || line.includes("Infinity")) return exactUsageRow(line);
  }
  return undefined;
}

const DIGITS = pythonRegex(String.raw`[0-9]+`, "g");

function exactUsageRow(line: string): Record<string, unknown> | undefined {
  const row = parsePolicyJsonObject(line);
  return row && { event: row.get("event"), run_key: row.get("run_key") };
}

function* usageLines(archives: readonly string[], active: string): Generator<string> {
  yield* archiveLines(archives);
  yield* ledgerLines(active);
}

/** Every usage row consumes capacity, even if multiple rows share an ID.
 * Retain only the keys needed by this capture while scanning historical segments. */
function recordedUsage(archives: readonly string[], text: string, rows: readonly BulkRow[]) {
  const wanted = new Set(rows.map((row) => row.key));
  const recorded = new Set<string>();
  let count = 0;
  for (const line of usageLines(archives, text)) {
    if (!line) continue;
    const row = usageRow(line);
    if (row === undefined) continue;
    const { event, run_key: runKey } = row;
    if (event !== "usage") continue;
    count++;
    if (typeof runKey === "string" && wanted.has(runKey)) recorded.add(runKey);
  }
  return { count, recorded };
}

/** `_usage_batch` over a strict read of the whole ledger: which rows are new, and do they fit. */
function batch(
  { real: path, archives }: Target,
  rows: readonly BulkRow[],
  host: string,
  limit: number,
  mode: BatchMode = "defer",
): Batch {
  const bytes = readPlain(path, ROTATE_BYTES) ?? Buffer.alloc(0);
  if (bytes.length > 0 && bytes[bytes.length - 1] !== 0x0a) deferNow(PARTIAL);
  // `textOf` keeps a leading BOM: Python skips such a row as invalid JSON.
  const text = textOf(bytes, bytes.length) ?? deferNow("the ledger is not UTF-8");
  const { count, recorded } = recordedUsage(archives, text, rows);
  const newKeys = new Set<string>();
  const added: string[] = [];
  let alreadyRecorded = 0;
  let inputDuplicates = 0;
  let matched = 0;
  let unknown = 0;
  const available = limit - count;
  let overLimit = false;
  for (const row of rows) {
    if (recorded.has(row.key)) {
      alreadyRecorded++;
      continue;
    }
    if (newKeys.has(row.key)) {
      inputDuplicates++;
      continue;
    }
    if (added.length >= available) {
      if (mode === "defer") return deferNow("the usage row limit");
      overLimit = true;
      break;
    }
    newKeys.add(row.key);
    added.push(row.line(host));
    matched += Number(row.usedMapping === true);
    unknown += Number(row.isUnknown === true);
  }
  const size = added.reduce((sum, line) => sum + Buffer.byteLength(line), bytes.length);
  checkBatchSize(size);
  const result: Batch = {
    added,
    existingSize: bytes.length,
    stats: { added: added.length, alreadyRecorded, inputDuplicates, matched, unknown },
  };
  if (overLimit) result.stats.overLimit = true;
  return result;
}

/** Python prepares the store before the bulk generator can report a source error. */
export function prepareBulkError(ledger: string, env: Env): void {
  const target = resolveLedger(ledger);
  const host = prepareHostId(env);
  batch(target, [], "", MAX_ROWS);
  if (target.missing) prepareLedgerDir(target.real);
  host.ensure();
}

/** Confirms a plain, readable single-layout ledger and host identity already exist on disk. */
export function requireExistingSingleLedger(ledger: string, env: Env): void {
  const target = resolveLedger(ledger);
  if (target.missing || readPlain(target.real, ROTATE_BYTES) === undefined)
    deferNow("ledger needs Python");
  const host = prepareHostId(env);
  if (host.value === undefined) deferNow("host identity needs Python");
  batch(target, [], host.value, MAX_ROWS);
}

/** Append the prefix admitted by `_usage_batch`, checking again under the writer lock. */
export function appendBulk(
  ledger: string,
  env: Env,
  rows: readonly BulkRow[],
  limit: number,
  mode: BatchMode = "defer",
): BulkStats {
  const target = resolveLedger(ledger);
  const { real, missing } = target;
  const host = prepareHostId(env);
  const marker = host.value ?? crypto.randomUUID().replaceAll("-", "");
  try {
    batch(target, rows, marker, limit, mode);
  } catch (error) {
    // A holder of the writer lock may still be appending the last row.
    if (!(error instanceof Error && error.message === PARTIAL && resolveLedger(real).locked))
      throw error;
  }
  if (!missing) {
    const writable = openPlain(real, O_WRONLY | O_APPEND);
    if (writable !== undefined) closeQuietly(writable);
  }
  if (missing) prepareLedgerDir(real);
  return withLedgerLock(real, () => {
    const { added, existingSize, stats } = batch(resolveLedger(real), rows, marker, limit, mode);
    const id = host.ensure();
    if (added.length > 0) {
      const preview = added.join("");
      const line = host.value === undefined ? replaceHostMarker(preview, marker, id) : preview;
      checkBatchSize(existingSize + Buffer.byteLength(line));
      appendRow(real, () => line, existingSize === 0);
    }
    return stats;
  });
}
