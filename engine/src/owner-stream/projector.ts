import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  fchmodSync,
} from "node:fs";
import { basename, dirname, resolve, join } from "node:path";

import { pythonRegex } from "../parity/regex.ts";
import { quoteSnippet, rawItem, recordValue } from "./sender.ts";
import type { Sender, StreamItem } from "./sender.ts";
import { t3Item, t3NonMessages } from "./t3-adapter.ts";

export type OwnerEntry = {
  ts: number;
  text: string;
  sender: Sender;
  anchor: string;
  anchorResolved: boolean;
  untimestamped?: boolean;
  inputIntent?: string;
};
type Counts = { unknown: number; skipped: number; corrupt: number; truncated: number };
export type Quality = Counts & {
  completeness: "complete" | "partial" | "incomplete";
  authorship: "verified" | "heuristic" | "unverified";
  warnings: string[];
};
type Cursor = { offset: number; line: number; terminated: boolean };
export type Projection = {
  warnings: string[];
  cursors: Map<string, Cursor>;
  assistants: Map<string, string[]>;
  lastTs: Map<string, number>;
  entries: OwnerEntry[];
  quality: Quality;
  session?: string;
  unanswered?: boolean;
};
export function emptyProjection(): Projection {
  const quality: Quality = {
    completeness: "incomplete",
    authorship: "unverified",
    unknown: 0,
    skipped: 0,
    corrupt: 0,
    truncated: 0,
    warnings: [],
  };
  return {
    warnings: quality.warnings,
    cursors: new Map(),
    assistants: new Map(),
    lastTs: new Map(),
    entries: [],
    quality,
  };
}

export function outsideGit(path: string): void {
  let dir = resolve(path);
  while (!existsSync(dir)) {
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  dir = realpathSync(dir);
  if (!lstatSync(dir).isDirectory()) dir = dirname(dir);
  do {
    if (existsSync(join(dir, ".git")))
      throw new Error(
        "Private state cannot be stored inside Git.\naction: Choose a stateRoot outside every Git repository.",
      );
    const parent = dirname(dir);
    if (parent === dir) return;
    dir = parent;
  } while (dir !== dirname(dir));
  if (existsSync(join(dir, ".git")))
    throw new Error(
      "Private state cannot be stored inside Git.\naction: Choose a stateRoot outside every Git repository.",
    );
}

export function writePrivate(path: string, text: string): void {
  outsideGit(path);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  outsideGit(path);
  const tmp = `${path}.${randomUUID()}.tmp`;
  const fd = openSync(tmp, "wx", 0o600);
  try {
    fchmodSync(fd, 0o600);
    writeFileSync(fd, text);
    fsyncSync(fd);
    renameSync(tmp, path);
  } finally {
    closeSync(fd);
    if (existsSync(tmp)) unlinkSync(tmp);
  }
}

function normal(text: string): string {
  return text
    .replaceAll(pythonRegex("[`*]", "g"), "")
    .replaceAll(pythonRegex("\\s+", "g"), " ")
    .trim()
    .toLowerCase();
}
function tail(text: string, max: number): string {
  const end = text.slice(-max);
  const questions = text
    .slice(0, Math.max(0, text.length - max))
    .split("\n")
    .filter((line) => pythonRegex("[?¿]").test(line))
    .join("\n");
  if (!questions) return end;
  const rest = max - questions.length - 1;
  return rest > 0 ? `${questions}\n${text.slice(-rest)}` : end;
}
function timestamp(raw: unknown): number | undefined {
  const value = typeof raw === "number" ? raw : typeof raw === "string" ? Date.parse(raw) : NaN;
  return Math.abs(value) <= 8.64e15 ? value : undefined;
}

function collect(state: Projection, item: StreamItem, path: string, max: number): void {
  const key = JSON.stringify([path, item.session]);
  const ts = timestamp(item.timestamp);
  if (ts !== undefined) state.lastTs.set(key, ts);
  const assistants = state.assistants.get(key) ?? [];
  if (item.sender === "assistant" && item.text) {
    assistants.push(item.text);
    state.assistants.set(key, assistants);
  }
  if (item.sender !== "owner" && item.sender !== "unverified_owner" && item.sender !== "unknown")
    return;
  if (item.sender === "unknown") state.quality.unknown++;
  const snippet = item.text.trimStart().startsWith("[") ? quoteSnippet(item.text) : undefined;
  const normalized = snippet === undefined ? "" : normal(snippet);
  const match =
    snippet === undefined
      ? assistants.at(-1)
      : assistants.findLast(
          (assistant) => normalized !== "" && normal(assistant).includes(normalized),
        );
  const anchor =
    item.quote ??
    (match !== undefined
      ? tail(match, max)
      : snippet === undefined
        ? ""
        : `UNRESOLVED_QUOTE ${snippet}`);
  state.entries.push({
    ts: ts ?? state.lastTs.get(key) ?? 0,
    text: item.text,
    sender: item.sender,
    anchor,
    anchorResolved: item.quote !== undefined || match !== undefined,
    ...(ts === undefined ? { untimestamped: true } : {}),
    ...(item.inputIntent === undefined ? {} : { inputIntent: item.inputIntent }),
  });
}

function readLines(
  fd: number,
  cursor: Cursor,
  visit: (bytes: Buffer, cursor: Cursor) => void,
): void {
  const buffer = Buffer.alloc(64 * 1024);
  let pending: Buffer[] = [];
  let position = cursor.offset;
  let read = readSync(fd, buffer, 0, buffer.length, position);
  while (read > 0) {
    let start = 0;
    for (
      let end = buffer.indexOf(10, start);
      end >= 0 && end < read;
      end = buffer.indexOf(10, start)
    ) {
      const bytes = buffer.subarray(start, end);
      visit(pending.length ? Buffer.concat([...pending, bytes]) : bytes, cursor);
      pending = [];
      start = end + 1;
      cursor.offset = position + start;
      cursor.line++;
      cursor.terminated = true;
    }
    if (start < read) pending.push(Buffer.from(buffer.subarray(start, read)));
    position += read;
    read = readSync(fd, buffer, 0, buffer.length, position);
  }
  if (pending.length) {
    visit(Buffer.concat(pending), cursor);
    cursor.offset = position;
    cursor.line++;
    cursor.terminated = false;
  }
}

function diagnostic(path: string, { line, offset }: Cursor, code: string): string {
  return JSON.stringify({ path, line, offset, code });
}

function readSource(state: Projection, path: string, max: number): boolean {
  const quality = state.quality;
  const name = basename(path);
  const full = name === "transcript_full.jsonl";
  const action = `action: Use ${join(dirname(path), "transcript_full.jsonl")}.`;
  if (name === "transcript.jsonl") {
    if (!quality.warnings.includes(action)) quality.warnings.push(action);
    return true;
  }
  const prior = state.cursors.get(path);
  const cursor = prior ? { ...prior } : { offset: 0, line: 1, terminated: true };
  const decoder = new TextDecoder("utf-8", { fatal: true });
  try {
    const fd = openSync(path, "r");
    try {
      const size = fstatSync(fd).size;
      if (size < cursor.offset) return false;
      if (!cursor.terminated && size > cursor.offset) {
        const boundary = Buffer.alloc(1);
        readSync(fd, boundary, 0, 1, cursor.offset);
        if (boundary[0] !== 10) return false;
        cursor.line--;
      }
      readLines(fd, cursor, (bytes, location) => {
        if (!bytes.length || (bytes.length === 1 && bytes[0] === 13)) return;
        let record;
        try {
          record = recordValue(JSON.parse(decoder.decode(bytes)));
          if (!record) throw new Error("Expected object");
        } catch {
          quality.corrupt++;
          quality.warnings.push(diagnostic(path, location, "INVALID_JSON"));
          return;
        }
        if (
          (record.truncated_fields ?? null) !== null ||
          (!full && typeof record.step_index === "number")
        ) {
          quality.truncated++;
          if (!quality.warnings.includes(action)) quality.warnings.push(action);
          return;
        }
        const item = rawItem(record, full);
        if (item) collect(state, item, path, max);
        else quality.skipped++;
      });
      state.cursors.set(path, cursor);
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    quality.warnings.push(
      diagnostic(path, cursor, (error as NodeJS.ErrnoException).code ?? "READ_ERROR"),
    );
  }
  return true;
}

export function project(
  paths: string[],
  previous: Projection = emptyProjection(),
  maxAnchorChars = 400,
): Projection {
  const quality = { ...previous.quality, warnings: [...previous.quality.warnings] };
  const result: Projection = {
    warnings: quality.warnings,
    cursors: new Map(previous.cursors),
    lastTs: new Map(previous.lastTs),
    assistants: new Map([...previous.assistants].map(([key, items]) => [key, items.slice()])),
    entries: previous.entries.slice(),
    quality,
  };
  for (const path of new Set(paths)) {
    if (!readSource(result, path, maxAnchorChars))
      return project(
        [...new Set([...previous.cursors.keys(), ...paths])],
        emptyProjection(),
        maxAnchorChars,
      );
  }
  if (paths.length) {
    quality.completeness =
      quality.corrupt || quality.truncated || quality.warnings.length ? "incomplete" : "partial";
    quality.authorship = quality.completeness === "incomplete" ? "unverified" : "heuristic";
  }
  result.entries.sort((a, b) => a.ts - b.ts);
  return result;
}

function indexT3Items(rows: unknown[], quality: Quality): Map<number, Record<string, unknown>> {
  const items = new Map<number, Record<string, unknown>>();
  for (const row of rows) {
    const item = recordValue(row);
    const position = item?.position;
    if (item && typeof position === "number" && Number.isSafeInteger(position) && position >= 0) {
      if (items.has(position)) quality.skipped++;
      else items.set(position, item);
    } else quality.corrupt++;
  }
  return items;
}

const closedRequests = new Set<unknown>(["completed", "cancelled", "failed", "interrupted"]);

function collectT3Items(
  result: Projection,
  items: Map<number, Record<string, unknown>>,
  session: string,
  maxAnchorChars: number,
): { identified: boolean; unattributed: boolean } {
  const quality = result.quality;
  let identified = false;
  let unattributed = false;
  let awaiting = false;
  let asking = false;
  for (const [, item] of [...items].sort(([a], [b]) => a - b)) {
    if (item.textTruncated === true || (item.nextTextOffset ?? null) !== null) quality.truncated++;
    if (
      item.type === "user_message" &&
      ["user", "agent", "system"].includes(String(item.createdBy))
    )
      identified = true;
    const adapted = t3Item(item);
    if (adapted?.sender === "unverified_owner") unattributed = true;
    if (adapted?.sender === "owner") awaiting = true;
    else if (adapted?.sender === "assistant" && adapted.text) awaiting = false;
    if (item.type === "user_input_request" && !closedRequests.has(item.status)) asking = true;
    if (adapted) collect(result, adapted, session, maxAnchorChars);
    else if (!t3NonMessages.has(item.type)) quality.skipped++;
  }
  result.unanswered = awaiting || asking;
  return { identified, unattributed };
}

export function projectT3(feed: unknown, maxAnchorChars = 400): Projection {
  const result = emptyProjection();
  const quality = result.quality;
  const page = recordValue(feed);
  const session = recordValue(page?.thread)?.threadId;
  if (!Array.isArray(page?.items) || typeof session !== "string") {
    quality.corrupt++;
    return result;
  }
  result.session = session;
  const items = indexT3Items(page.items, quality);
  const { identified, unattributed } = collectT3Items(result, items, session, maxAnchorChars);
  if (page.hasMore !== false || (page.earlierPosition ?? null) !== null || !items.has(0))
    quality.warnings.push(
      "action: Read all T3 items from the beginning and fetch any truncated item text.",
    );
  const dropped = quality.skipped + quality.unknown + quality.corrupt + quality.truncated;
  if (identified && !unattributed && dropped === 0 && !quality.warnings.length) {
    quality.completeness = "complete";
    quality.authorship = "verified";
  }
  return result;
}
