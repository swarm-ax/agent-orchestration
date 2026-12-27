/**
 * Post-release defer-health assessment for `PROVEN` commands (#618, section 10.2). Reads at most the
 * last 256 KiB / 24 h of `engine-calls-YYYY-MM-DD.jsonl` and flags degraded native answer rates or
 * `"other"` bucket drift. Advisory only: returns 0 bytes when healthy or when `engine-calls/` is
 * absent.
 */
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
} from "node:fs";
import { join } from "node:path";

import { pythonRegex } from "../parity/regex.ts";
import { skillFile } from "../skill-dir.ts";
import { recordDir } from "./record.ts";
import type { Env } from "./router.ts";
import { PROVEN } from "./stages.ts";

const MAX_BYTES = 256 * 1024;
const WINDOW_MS = 24 * 60 * 60 * 1000;
const MIN_DEGRADED_CALLS = 20;
const MIN_NATIVE_RATE = 0.8;
const MIN_OTHER_COUNT = 5;
const MIN_OTHER_RATE = 0.05;

const DAY_FILE = pythonRegex(String.raw`^engine-calls-[0-9]{4}-[0-9]{2}-[0-9]{2}\.jsonl$`);
const HELP_FLAGS: ReadonlySet<string> = new Set(["--help", "-h", "--self-check"]);
const IGNORED_DEFERS: ReadonlySet<string> = new Set([
  "stage not approved",
  "form not proven",
  "explicit override",
]);

interface CallRow {
  v?: number;
  at?: string;
  command?: string;
  flags?: readonly string[];
  exit?: number | undefined;
  defer?: string | undefined;
}

/** @public Read by `tooling/shadow-counts.ts`. */
export interface DeferHealthOptions {
  now?: number;
  proven?: ReadonlySet<string>;
}

/** @public Read by `tooling/shadow-counts.ts`. */
export interface CommandDeferHealth {
  command: string;
  answered: number;
  deferred: number;
  total: number;
  handlerFailed: number;
  other: number;
  topReasons: readonly { reason: string; count: number }[];
  degraded: boolean;
  otherBlind: boolean;
}

function isHandlerFailed(defer: string): boolean {
  return defer === "handler failed" || defer.startsWith("handler failed:");
}

function parseRows(text: string, dropFirst: boolean): CallRow[] {
  const lines = text.split("\n");
  if (dropFirst) lines.shift();
  const rows: CallRow[] = [];
  for (const line of lines) {
    if (line === "") continue;
    try {
      const parsed = JSON.parse(line) as CallRow | null;
      if (parsed !== null && parsed.v === 1 && typeof parsed.command === "string")
        rows.push(parsed);
    } catch {
      // Ignore torn or invalid lines.
    }
  }
  return rows;
}

function readTail(
  path: string,
  limit: number,
): { text: string; bytes: number; truncated: boolean } {
  let fd = -1;
  try {
    // Nonblocking: opening a FIFO must not hang `check` or `board`.
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    const stats = fstatSync(fd);
    const size = stats.isFile() ? stats.size : 0;
    if (size === 0 || limit <= 0) return { text: "", bytes: 0, truncated: false };
    const toRead = Math.min(size, limit);
    const offset = size - toRead;
    const buf = Buffer.alloc(toRead);
    let read = 0;
    while (read < toRead) {
      const n = readSync(fd, buf, read, toRead - read, offset + read);
      if (n <= 0) break;
      read += n;
    }
    return { text: buf.subarray(0, read).toString("utf8"), bytes: read, truncated: offset > 0 };
  } catch {
    return { text: "", bytes: 0, truncated: false };
  } finally {
    if (fd !== -1) closeSync(fd);
  }
}

interface Acc {
  answered: number;
  deferred: number;
  handlerFailed: number;
  other: number;
  reasons: Map<string, number>;
}

function tallyRow(row: CallRow, acc: Acc, cutoff: number): void {
  if (typeof row.at === "string") {
    const ts = Date.parse(row.at);
    if (Number.isNaN(ts) || ts < cutoff) return;
  }
  if (row.flags !== undefined && row.flags.some((f) => HELP_FLAGS.has(f))) return;
  if (typeof row.defer === "string") {
    if (IGNORED_DEFERS.has(row.defer)) return;
    acc.deferred += 1;
    if (isHandlerFailed(row.defer)) acc.handlerFailed += 1;
    if (row.defer === "other") acc.other += 1;
    acc.reasons.set(row.defer, (acc.reasons.get(row.defer) ?? 0) + 1);
  } else if (typeof row.exit === "number") {
    acc.answered += 1;
  }
}

/**
 * Pure assessment over recorded rows in the 24 h window for `PROVEN` commands.
 *
 * @public
 */
export function assessDeferHealth(
  rows: readonly CallRow[],
  options: DeferHealthOptions = {},
): CommandDeferHealth[] {
  const now = options.now ?? Date.now();
  const cutoff = now - WINDOW_MS;
  const proven = options.proven ?? PROVEN;
  const byCmd = new Map<string, Acc>();
  for (const cmd of proven)
    byCmd.set(cmd, { answered: 0, deferred: 0, handlerFailed: 0, other: 0, reasons: new Map() });

  for (const row of rows) {
    if (typeof row.command !== "string") continue;
    const acc = byCmd.get(row.command);
    if (acc !== undefined) tallyRow(row, acc, cutoff);
  }

  const out: CommandDeferHealth[] = [];
  for (const [command, acc] of Array.from(byCmd)) {
    const total = acc.answered + acc.deferred;
    const topReasons = [...acc.reasons.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([reason, count]) => ({ reason, count }));
    const degraded =
      total >= MIN_DEGRADED_CALLS &&
      (acc.answered / total < MIN_NATIVE_RATE || acc.handlerFailed >= 1);
    const otherBlind =
      acc.other >= MIN_OTHER_COUNT && total > 0 && acc.other / total >= MIN_OTHER_RATE;
    out.push({
      command,
      answered: acc.answered,
      deferred: acc.deferred,
      total,
      handlerFailed: acc.handlerFailed,
      other: acc.other,
      topReasons,
      degraded,
      otherBlind,
    });
  }
  return out;
}

/** @public Reads at most 256 KiB of recent `engine-calls-*.jsonl` files and assesses `PROVEN` commands. */
export function readDeferHealth(env: Env, options: DeferHealthOptions = {}): CommandDeferHealth[] {
  const dir = recordDir(env);
  if (dir === undefined || lstatSync(dir, { throwIfNoEntry: false }) === undefined) return [];
  const files = readdirSync(dir)
    .filter((name) => DAY_FILE.test(name))
    .toSorted()
    .reverse();
  if (files.length === 0) return [];
  let remaining = MAX_BYTES;
  const rows: CallRow[] = [];
  for (const name of files) {
    if (remaining <= 0) break;
    const chunk = readTail(join(dir, name), remaining);
    remaining -= chunk.bytes;
    if (chunk.text !== "") rows.push(...parseRows(chunk.text, chunk.truncated));
  }
  return assessDeferHealth(rows, options);
}

/** The advisory `check` and `board` print; `""` when healthy, absent or unreadable. */
export function deferHealthNote(env: Env): string {
  try {
    // Keep canaries measurable without advising hosts to disable them.
    const stats = readDeferHealth(env);
    if (!stats.some((item) => item.degraded || item.otherBlind)) return "";
    const launcher = readFileSync(skillFile("scripts/orch-launcher.sh"), "utf8");
    const prefix = "RELEASED='";
    const line = launcher.split("\n").find((row) => row.startsWith(prefix) && row.endsWith("'"));
    const released = line?.slice(prefix.length, -1).split(" ") ?? [];
    return formatDeferHealth(stats.filter((item) => released.includes(item.command)));
  } catch {
    return "";
  }
}

// The one edit that works on any host, installed with or without the repository.
const pin = (command: string): string =>
  `action: set preferences.runtime.slice_overrides.${command}: python in assets.yaml to pin Python`;

/** @public Formats advisory `note:` + `action:` lines; returns `""` when every command is healthy. */
export function formatDeferHealth(stats: readonly CommandDeferHealth[]): string {
  const lines: string[] = [];
  for (const item of stats) {
    if (item.degraded) {
      const pct = Math.round((item.answered / item.total) * 100);
      const top = item.topReasons[0];
      const topText = top === undefined ? "none" : `${top.reason}=${top.count}`;
      const detail = item.otherBlind
        ? `top defer: ${topText}, other=${item.other}/${item.total}`
        : `top defer: ${topText}`;
      lines.push(
        `note: released engine command ${item.command} answered only ${item.answered}/${item.total} (${pct}%) in 24h (${detail})`,
      );
      lines.push(pin(item.command));
    } else if (item.otherBlind) {
      const pct = Math.round((item.other / item.total) * 100);
      lines.push(
        `note: released engine command ${item.command} recorded ${item.other}/${item.total} (${pct}%) defers as "other" in 24h`,
      );
      lines.push(pin(item.command));
    }
  }
  return lines.length === 0 ? "" : lines.join("\n") + "\n";
}
