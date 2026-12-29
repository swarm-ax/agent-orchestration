import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { join, resolve } from "node:path";

import { pythonRegex } from "../../parity/regex.ts";
import { markWrite } from "../../slice-router/wrote.ts";
import { removeMarkedFile, writeAtomic } from "../board/snapshot.ts";
import { handled, type SelectionResult } from "../selection/types.ts";
import type { OpsContext } from "./result.ts";
import { Deferral, tryStampOf } from "./usage-codex.ts";
import { appendBulk, UsageWriteFailed } from "./usage-store.ts";

type Cursor = { dev: number; ino: number; offset: number; generation: number };
type Cursors = Record<string, Cursor>;
type Row = { key: string; line: (host: string) => string };
const hash = (value: string): string => createHash("sha256").update(value).digest("hex");
const count = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const field = (value?: number): object =>
  value === undefined ? { provenance: "unknown" } : { value, provenance: "observed" };

function directories(path: string): string[] {
  try {
    return fs
      .readdirSync(path, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(path, entry.name))
      .sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

function transcripts(root: string): string[] {
  return directories(root).flatMap((provider) =>
    directories(join(provider, "antigravity-acp", "brain")).map((session) =>
      join(session, ".system_generated", "logs", "transcript.jsonl"),
    ),
  );
}

function readCursors(path: string): Cursors {
  let value: unknown;
  try {
    const fd = fs.openSync(
      path,
      fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW,
    );
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.size > 4 * 1024 * 1024)
        throw new Error("cursor is not a regular file or exceeds 4 MiB");
      value = JSON.parse(fs.readFileSync(fd, "utf8"));
    } finally {
      fs.closeSync(fd);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new Error("invalid or unreadable cursor; restore the cursor file from backup");
  }
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error("invalid cursor; restore the cursor file from backup");
  for (const cursor of Object.values(value as Record<string, unknown>)) {
    if (
      typeof cursor !== "object" ||
      cursor === null ||
      !count((cursor as Record<string, unknown>).dev) ||
      !count((cursor as Record<string, unknown>).ino) ||
      !count((cursor as Record<string, unknown>).offset) ||
      !count((cursor as Record<string, unknown>).generation)
    )
      throw new Error("invalid cursor entry; restore the cursor file from backup");
  }
  return value as Cursors;
}

function rowOf(
  record: Record<string, unknown>,
  path: string,
  identity: string,
  offset: number,
  stamp: string,
  version: string,
): Row | undefined {
  if (
    record.type !== "PLANNER_RESPONSE" ||
    !count(record.input_tokens) ||
    !count(record.cache_read_tokens) ||
    !count(record.output_tokens)
  )
    return undefined;
  const total = record.input_tokens + record.cache_read_tokens;
  if (!Number.isSafeInteger(total))
    throw new Error("token count exceeds the supported integer range");
  const key = hash(JSON.stringify(["antigravity", path, identity, offset]));
  const model =
    typeof record.model === "string" &&
    pythonRegex(String.raw`^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,199}\Z`).test(record.model)
      ? record.model
      : undefined;
  const rawTime = record.created_at ?? record.timestamp;
  const observed = tryStampOf(rawTime)?.iso;
  const usage = {
    input_tokens: field(total),
    cached_input_tokens: field(record.cache_read_tokens),
    output_tokens: field(record.output_tokens),
    cache_write_input_tokens: field(),
    duration_ms: field(),
    context_input_tokens: field(total),
    context_cached_input_tokens: field(record.cache_read_tokens),
    context_window: field(),
    usd: field(),
  };
  return {
    key,
    line: (host) =>
      JSON.stringify({
        event: "usage",
        run_key: key,
        source: "antigravity",
        role: "unknown",
        usage,
        ...(model === undefined ? {} : { model }),
        ...(observed === undefined ? {} : { observed_at: observed }),
        ts: stamp,
        host_id: host,
        idempotency_key: randomUUID().replaceAll("-", ""),
        skill_version: version,
      }) + "\n",
  };
}

function parseTranscriptLine(
  line: Buffer,
  path: string,
  identity: string,
  offset: number,
  stamp: string,
  version: string,
): { row?: Row; marker: number } {
  let record: unknown;
  try {
    record = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(line));
  } catch {
    throw new Error("transcript contains an invalid complete JSON line");
  }
  if (typeof record !== "object" || record === null || Array.isArray(record)) return { marker: 0 };
  const obj = record as Record<string, unknown>;
  const marker =
    typeof obj.type === "string" &&
    ["COMPACT", "CHECKPOINT", "REFRESH"].some((part) =>
      (obj.type as string).toUpperCase().includes(part),
    )
      ? 1
      : 0;
  const row = rowOf(obj, path, identity, offset, stamp, version);
  return row === undefined ? { marker } : { marker, row };
}

function readTranscript(
  path: string,
  previous: Cursor | undefined,
  stamp: string,
  version: string,
  rows: Row[],
): { cursor: Cursor; markers: number } | undefined {
  let fd: number;
  try {
    fd = fs.openSync(
      path,
      fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW,
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    const info = fs.fstatSync(fd);
    if (!info.isFile()) throw new Error("transcript is not a regular file");
    const same = previous?.dev === info.dev && previous.ino === info.ino;
    const truncated = same && info.size < previous.offset;
    const generation = same ? previous.generation + (truncated ? 1 : 0) : 0;
    const identity = `${info.dev}:${info.ino}:${generation}`;
    let offset = same && !truncated ? previous.offset : 0;
    let position = offset;
    let pending = Buffer.alloc(0);
    let markers = 0;
    const chunk = Buffer.alloc(64 * 1024);
    while (position < info.size) {
      const size = fs.readSync(
        fd,
        chunk,
        0,
        Math.min(chunk.length, info.size - position),
        position,
      );
      if (size === 0) throw new Error("transcript changed during read");
      position += size;
      pending = Buffer.concat([pending, chunk.subarray(0, size)]);
      let end: number;
      while ((end = pending.indexOf(10)) >= 0) {
        const line = pending.subarray(0, end);
        if (line.length > 0) {
          const item = parseTranscriptLine(line, path, identity, offset, stamp, version);
          markers += item.marker;
          if (item.row !== undefined) rows.push(item.row);
        }
        offset += end + 1;
        pending = pending.subarray(end + 1);
      }
      if (pending.length > 8 * 1024 * 1024) throw new Error("transcript line exceeds 8 MiB");
    }
    if (fs.fstatSync(fd).size < info.size) throw new Error("transcript changed during read");
    return { cursor: { dev: info.dev, ino: info.ino, offset, generation }, markers };
  } finally {
    fs.closeSync(fd);
  }
}

export function importAntigravity(
  root: string,
  stateDir: string,
  ledger: string,
  ctx: OpsContext,
  stamp: string,
  version: string,
  limit: number,
): SelectionResult {
  const cursorPath = join(stateDir, `antigravity-${hash(resolve(ledger))}.json`);
  const lock = `${cursorPath}.lock`;
  let locked = false;
  try {
    markWrite(cursorPath);
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const fd = fs.openSync(lock, "wx", 0o600);
    locked = true;
    fs.closeSync(fd);
    const cursors = readCursors(cursorPath);
    const rows: Row[] = [];
    let markers = 0;
    const warnings: string[] = [];
    for (const path of transcripts(root)) {
      const before = rows.length;
      let result: ReturnType<typeof readTranscript>;
      try {
        result = readTranscript(path, cursors[path], stamp, version, rows);
      } catch (error) {
        rows.length = before;
        warnings.push(
          `warning: cannot import ${path} (${error instanceof Error ? error.message : "unknown error"})`,
          `action: repair or remove ${path}, then retry usage --from antigravity`,
        );
        continue;
      }
      if (result !== undefined) {
        cursors[path] = result.cursor;
        markers += result.markers;
      }
    }
    const stats = appendBulk(ledger, ctx.env, rows, limit);
    if (!writeAtomic(cursorPath, JSON.stringify(cursors), 0o600, true))
      throw new Error("cannot save cursor");
    return handled(0, [
      `usage: ${stats.added} recorded, ${stats.alreadyRecorded + stats.inputDuplicates} already recorded, ${markers} markers`,
      ...(warnings.length === 0 ? ["action: none"] : warnings),
    ]);
  } catch (error) {
    if (error instanceof Deferral) throw error;
    if ((error as NodeJS.ErrnoException).code === "EEXIST" && !locked)
      return handled(1, [
        "error: cursor is locked by another import",
        `action: if no importer is running, remove ${lock} and retry usage --from antigravity`,
      ]);
    const message =
      error instanceof UsageWriteFailed
        ? "ledger write failed; rows may already exist"
        : `import failed (${error instanceof Error ? error.message : "unknown error"})`;
    return handled(1, [
      `error: ${message}`,
      `action: inspect ${cursorPath} and ${ledger}, restore access or the cursor from backup, then retry usage --from antigravity`,
    ]);
  } finally {
    if (locked) removeMarkedFile(lock);
  }
}
