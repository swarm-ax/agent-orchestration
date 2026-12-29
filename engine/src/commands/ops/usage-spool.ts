// In-memory-first spool buffer for mapped usage capture (`orch_usage.py` `_MAPPED_USAGE_SPOOL_BYTES`).
// Stays in memory until serialized observations exceed `maxBytes`, then spills to a private temp file.
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { markWrite } from "../../slice-router/wrote.ts";
import { appendBulk, type BulkRow } from "./usage-store.ts";

export const MAPPED_USAGE_SPOOL_BYTES = 16 * 1024 * 1024;

export type MappedUsageSpoolOptions = {
  maxBytes?: number;
  tmpDir?: () => string;
};

/** Buffers JSON-serialized records in memory up to `maxBytes`, spilling to a private temp file beyond it. */
export class MappedUsageSpool<T> {
  private readonly maxBytes: number;
  private readonly tmpDir: () => string;
  private chunks: string[] = [];
  private sizeBytes = 0;
  private spillDir: string | undefined;
  private spillPath: string | undefined;
  private spillFd: number | undefined;

  constructor(options: MappedUsageSpoolOptions = {}) {
    this.maxBytes = options.maxBytes ?? MAPPED_USAGE_SPOOL_BYTES;
    this.tmpDir = options.tmpDir ?? tmpdir;
  }

  get spilled(): boolean {
    return this.spillFd !== undefined;
  }

  write(record: T): void {
    const line = JSON.stringify(record) + "\n";
    const lineBytes = Buffer.byteLength(line, "utf8");
    if (this.spillFd === undefined || this.spillPath === undefined) {
      if (this.sizeBytes + lineBytes <= this.maxBytes) {
        this.chunks.push(line);
        this.sizeBytes += lineBytes;
        return;
      }
      this.spillToDisk();
    }
    const fd = this.spillFd;
    const path = this.spillPath;
    if (fd === undefined || path === undefined) throw new Error("spool spill file unavailable");
    markWrite(path);
    writeSync(fd, line, null, "utf8");
    this.sizeBytes += lineBytes;
  }

  read(): T[] {
    const text =
      this.spillPath === undefined ? this.chunks.join("") : readFileSync(this.spillPath, "utf8");
    if (text === "") return [];
    return text
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line) as T);
  }

  close(): void {
    if (this.spillFd !== undefined) {
      try {
        closeSync(this.spillFd);
      } finally {
        this.spillFd = undefined;
      }
    }
    if (this.spillDir !== undefined) {
      const dir = this.spillDir;
      this.spillDir = undefined;
      this.spillPath = undefined;
      markWrite(dir);
      rmSync(dir, { recursive: true, force: true });
    }
    this.chunks = [];
    this.sizeBytes = 0;
  }

  private spillToDisk(): void {
    const dir = mkdtempSync(join(this.tmpDir(), "orch-usage-spool-"));
    const path = join(dir, "observations.jsonl");
    const fd = openSync(path, "w+", 0o600);
    this.spillDir = dir;
    this.spillPath = path;
    this.spillFd = fd;
    markWrite(path);
    for (const chunk of this.chunks) writeSync(fd, chunk, null, "utf8");
    this.chunks = [];
  }
}

export type MappedUsageResult = {
  recorded: number;
  alreadyRecorded: number;
  matched: number;
  spilled: boolean;
  summary: string;
};

/** Scans observations into a `MappedUsageSpool`, attributes them via `resolve`, and persists new rows via `appendBulk`. */
export function runMappedUsage<T extends { key: string; threadId?: string }>(params: {
  observations: Iterable<T>;
  aliases: ReadonlyMap<string, string>;
  ledger: string;
  env: Readonly<Record<string, string | undefined>>;
  maxRows: number;
  spoolOptions?: MappedUsageSpoolOptions;
  toBulkRow: (observation: T, matchedRef: string | undefined) => BulkRow;
}): MappedUsageResult {
  const spool = new MappedUsageSpool<T>(params.spoolOptions);
  try {
    for (const observation of params.observations) spool.write(observation);
    const buffered = spool.read();
    let matched = 0;
    const bulk: BulkRow[] = [];
    for (const observation of buffered) {
      const ref =
        observation.threadId === undefined ? undefined : params.aliases.get(observation.threadId);
      if (ref !== undefined) matched += 1;
      bulk.push(params.toBulkRow(observation, ref));
    }
    const recorded = appendBulk(params.ledger, params.env, bulk, params.maxRows);
    const alreadyRecorded = buffered.length - recorded;
    const summary = `usage: ${recorded} recorded, ${alreadyRecorded} already recorded, ${matched} matched to plan threads`;
    return { recorded, alreadyRecorded, matched, spilled: spool.spilled, summary };
  } finally {
    spool.close();
  }
}
