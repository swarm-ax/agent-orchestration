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
import { dirname, resolve, join } from "node:path";

import { pythonRegex } from "../parity/regex.ts";
import { classifySender, contentText, quoteSnippet } from "./sender.ts";
import type { RecordValue, Sender } from "./sender.ts";

export type OwnerEntry = {
  ts: number;
  text: string;
  sender: Sender;
  anchor: string;
  anchorResolved: boolean;
  untimestamped?: boolean;
};
type Assistant = { ts: number; text: string; path: string };
export type Projection = {
  offsets: Record<string, number>;
  lastTsByPath: Record<string, number>;
  assistants: Assistant[];
  entries: OwnerEntry[];
  skippedRecords: number;
  warnings: string[];
};
export function emptyProjection(): Projection {
  return {
    offsets: {},
    lastTsByPath: {},
    assistants: [],
    entries: [],
    skippedRecords: 0,
    warnings: [],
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

function readDelta(path: string, offset: number): { records: RecordValue[]; offset: number } {
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    if (offset > size || offset < 0)
      throw new Error(
        `Transcript changed: ${path}\naction: Rebuild the projection from byte offset 0.`,
      );
    const buffer = Buffer.alloc(size - offset);
    let bytes = 0;
    while (bytes < buffer.length) {
      const n = readSync(fd, buffer, bytes, buffer.length - bytes, offset + bytes);
      if (!n) break;
      bytes += n;
    }
    if (bytes === 0) return { records: [], offset };
    const end = buffer.lastIndexOf(10, bytes - 1);
    if (end < 0) return { records: [], offset };
    const records = buffer
      .subarray(0, end)
      .toString("utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as RecordValue);
    return { records, offset: offset + end + 1 };
  } finally {
    closeSync(fd);
  }
}

function interactive(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content
    .filter(
      (b: RecordValue) =>
        b.type === "tool_use" &&
        pythonRegex("^(?:ask_question|AskUserQuestion)$", "i").test(String(b.name)),
    )
    .map((b: RecordValue) => JSON.stringify(b.input ?? ""))
    .join("\n");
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
function optionalTimestamp(record: RecordValue): number | undefined {
  const raw = record.timestamp ?? record.ts;
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : undefined;
  if (typeof raw !== "string" || raw.trim().length === 0) return undefined;
  const ts = Date.parse(raw);
  return Number.isFinite(ts) ? ts : undefined;
}

type PendingUser = {
  ts: number;
  untimestamped: boolean;
  text: string;
  sender: Sender;
  path: string;
};

function collectRecord(
  record: RecordValue,
  path: string,
  assistants: Assistant[],
  users: PendingUser[],
  warnings: string[],
  lastTs: number,
): { skipped: boolean; lastTs: number } {
  if (
    record.type !== undefined &&
    record.type !== "assistant" &&
    record.type !== "user" &&
    record.type !== "message"
  )
    return { skipped: true, lastTs };
  const message = (record.message ?? record) as RecordValue;
  const role = message.role ?? record.type;
  if (role !== "assistant" && role !== "user") return { skipped: true, lastTs };
  const parsedTs = optionalTimestamp(record);
  const text = contentText(message.content);
  if (role === "assistant") {
    if (parsedTs === undefined) return { skipped: true, lastTs };
    const combined = [text, interactive(message.content)].filter(Boolean).join("\n");
    if (combined) assistants.push({ ts: parsedTs, text: combined, path });
    return { skipped: false, lastTs: Math.max(lastTs, parsedTs) };
  }
  const sender = classifySender(record);
  if (sender !== "owner" && sender !== "unknown") return { skipped: false, lastTs };
  if (parsedTs !== undefined) {
    users.push({ ts: parsedTs, untimestamped: false, text, sender, path });
    return { skipped: false, lastTs: Math.max(lastTs, parsedTs) };
  }
  warnings.push(
    "warning: retained owner message without timestamp at stream position.\naction: ensure the harness emits timestamps for user turns.",
  );
  users.push({ ts: lastTs, untimestamped: true, text, sender, path });
  return { skipped: false, lastTs };
}

export function project(
  paths: string[],
  previous: Projection = emptyProjection(),
  maxAnchorChars = 400,
): Projection {
  const offsets = { ...previous.offsets };
  const records: { record: RecordValue; path: string }[] = [];
  for (const path of paths) {
    const delta = readDelta(path, offsets[path] ?? 0);
    offsets[path] = delta.offset;
    records.push(...delta.records.map((record) => ({ record, path })));
  }
  const assistants = [...previous.assistants];
  const users: PendingUser[] = [];
  let skippedRecords = previous.skippedRecords;
  const warnings = [...previous.warnings];
  const lastTsByPath = { ...previous.lastTsByPath };
  for (const { record, path } of records) {
    const step = collectRecord(record, path, assistants, users, warnings, lastTsByPath[path] ?? 0);
    lastTsByPath[path] = step.lastTs;
    if (step.skipped) skippedRecords += 1;
  }
  assistants.sort((a, b) => a.ts - b.ts);
  const entries = users.map((user): OwnerEntry => {
    const snippet = quoteSnippet(user.text);
    const matches = assistants.filter(
      (a) =>
        (user.untimestamped ? a.ts <= user.ts : a.ts < user.ts) &&
        (!user.untimestamped || snippet !== undefined || a.path === user.path) &&
        (snippet === undefined ||
          (normal(snippet) !== "" && normal(a.text).includes(normal(snippet)))),
    );
    const original = matches.at(-1);
    const anchor = original
      ? tail(original.text, maxAnchorChars)
      : snippet !== undefined
        ? `UNRESOLVED_QUOTE ${snippet}`
        : "";
    return {
      ts: user.ts,
      text: user.text,
      sender: user.sender,
      anchor,
      anchorResolved: Boolean(original),
      ...(user.untimestamped ? { untimestamped: true } : {}),
    };
  });
  return {
    offsets,
    lastTsByPath,
    assistants,
    entries: [...previous.entries, ...entries].sort((a, b) => a.ts - b.ts),
    skippedRecords,
    warnings,
  };
}
