import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { basename, dirname, join } from "node:path";

import { atomicExchange } from "./atomic-exchange.ts";
import { checkSidecars, openReceipts, requirePrivate, sync } from "./idempotency-database.ts";
import { parseReceipt } from "./idempotency-receipt.ts";
import { deadline, locked, transaction, type Deadline } from "./index-store/locks.ts";
import { pythonRegex } from "./parity/regex.ts";

const stat = (path: string) => fs.lstatSync(path, { throwIfNoEntry: false });
const identity = (info: fs.Stats) => String(info.dev) + "-" + String(info.ino);
const lock = pythonRegex(String.raw`^(?:lock-[0-9a-f]{3}|\.sweep\.lock)\Z`);
const receipt = pythonRegex(String.raw`^[0-9a-f]{64}\.json\Z`);
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const retry =
  "action: keep the receipt directory intact. Use an engine and volume supporting atomic exchange with the same assets and retry the original command with the same key";
function insist(ok: boolean): asserts ok {
  if (!ok) throw new Error("ambiguous receipt migration");
}

type Row = { name: string; body: string; finished: number; written: number };

function inspect(dir: string, limit: Deadline): Row[] {
  const info = fs.lstatSync(dir);
  insist(info.isDirectory() && info.uid === process.getuid?.() && (info.mode & 0o077) === 0);
  // Once the public name is a file, late waiters fail their inode check. Drain
  // every potentially admitted writer before taking a new directory listing.
  const locks = fs.readdirSync(dir).filter((name) => lock.test(name));
  for (const name of locks) {
    const path = join(dir, name);
    const entry = fs.lstatSync(path);
    insist(entry.isFile() && entry.nlink === 1 && entry.uid === info.uid && entry.size === 0);
  }
  if (locks.length) {
    const remaining = Math.ceil(limit.end - performance.now());
    if (remaining <= 0) throw new Error("receipt lock deadline");
    // One shell per listing. Only validated basenames go through argv, never
    // shell source. Open read-only so even a failed probe creates nothing.
    const probe = spawnSync(
      "/bin/sh",
      ["-c", 'for name do /usr/bin/flock -xn 3 3<"$name" || exit 1; done', "drain", ...locks],
      {
        cwd: dir,
        env: {},
        timeout: remaining,
      },
    );
    if (probe.status !== 0) throw new Error("receipt lock busy or unavailable");
  }
  const rows: Row[] = [];
  for (const name of fs.readdirSync(dir)) {
    if (lock.test(name)) continue;
    const path = join(dir, name);
    const entry = fs.lstatSync(path);
    requirePrivate(entry);
    if (name === ".sweep" && entry.size === 0) continue;
    insist(receipt.test(name));
    const body = decoder.decode(fs.readFileSync(path));
    const finished = parseReceipt(body).result === undefined ? 0 : 1;
    // Date.now() and the v1 expiry predicate compare integer milliseconds. The
    // first eligible tick is ceil(ns/1e6), even one nanosecond past a tick.
    const ns = fs.lstatSync(path, { bigint: true }).mtimeNs;
    const written = Number(ns / 1000000n) + (ns % 1000000n > 0n ? 1 : 0);
    rows.push({ name: name.slice(0, 64), body, finished, written });
  }
  return rows;
}

type Public = "missing" | "directory" | "file";
type Attempt = "none" | "regular" | "directory";
const transitions = {
  missing: { none: "open", regular: null, directory: null },
  directory: { none: "exchange", regular: "revoke", directory: null },
  file: { none: "open", regular: null, directory: "resume" },
} as const satisfies Record<Public, Record<Attempt, string | null>>;

export function transition(
  publicName: Public,
  attempt: Attempt,
):
  | { ok: false; error: "illegal-transition" }
  | { ok: true; next: NonNullable<(typeof transitions)[Public][Attempt]> } {
  const next = transitions[publicName][attempt];
  return next === null
    ? ({ ok: false, error: "illegal-transition" } as const)
    : ({ ok: true, next } as const);
}

function marker(path: string, tag: string): boolean {
  const entry = fs.lstatSync(path);
  requirePrivate(entry);
  return entry.size === tag.length && fs.readFileSync(path, "utf8") === tag;
}

function revoke(path: string, tag: string): void {
  insist(marker(path, tag));
  // unlink cannot remove a directory if a surviving child wins this race.
  fs.unlinkSync(path);
  sync(dirname(path));
}

function stop(root: string, original: fs.Stats, limit: Deadline): string {
  checkSidecars(root, false);
  inspect(root, limit);
  const tag = basename(root) + ".exchange-" + identity(original) + "-" + randomUUID();
  const path = join(dirname(root), tag);
  const scratch = fs.mkdtempSync(root + ".staging-");
  try {
    const file = join(scratch, "barrier");
    fs.writeFileSync(file, tag, { flag: "wx", mode: 0o600 });
    sync(file);
    fs.renameSync(file, path);
  } finally {
    fs.rmSync(scratch, { recursive: true });
  }
  sync(dirname(root));
  const barrier = identity(fs.lstatSync(path));
  let cause = "";
  try {
    const result = atomicExchange(root, path);
    cause = result.code + " " + result.message;
  } catch (error) {
    // Extraction cleanup can throw even after renameat2 committed.
    cause = String(error);
  }
  const moved = fs.lstatSync(path);
  const current = fs.lstatSync(root);
  if (moved.isFile() && identity(moved) === barrier && identity(current) === identity(original)) {
    revoke(path, tag);
    throw new Error(cause || "exchange failed");
  }
  insist(
    moved.isDirectory() &&
      identity(moved) === identity(original) &&
      identity(current) === barrier &&
      marker(root, tag),
  );
  return path;
}

function publish(root: string, rows: Row[], limit: Deadline, tag: string): void {
  const dir = fs.mkdtempSync(root + ".staging-");
  const path = join(dir, "store");
  try {
    const db = openReceipts(path, limit);
    try {
      transaction(db, limit, () => {
        const insert = db.prepare("INSERT INTO receipts VALUES (?,?,?,?)");
        for (const row of rows) insert.run(row.name, row.body, row.finished, row.written);
      });
    } finally {
      db.close();
    }
    checkSidecars(path, false);
    sync(path);
    sync(dir);
    checkSidecars(root, false);
    insist(marker(root, tag));
    fs.renameSync(path, root);
    sync(dirname(root));
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
}

function resume(root: string, path: string, limit: Deadline): void {
  const parent = dirname(root);
  sync(parent);
  const tag = basename(path);
  const legacy = fs.lstatSync(path);
  insist(tag.startsWith(basename(root) + ".exchange-" + identity(legacy) + "-"));
  checkSidecars(root, false);
  const rows = inspect(path, limit);
  if (marker(root, tag)) publish(root, rows, limit, tag);
  const db = openReceipts(root, limit);
  try {
    const read = db.prepare("SELECT body,finished,written_ms FROM receipts WHERE name=?");
    for (const row of rows) {
      const saved = read.get(row.name);
      insist(
        saved?.body === row.body &&
          saved.finished === row.finished &&
          saved.written_ms === row.written,
      );
    }
  } finally {
    db.close();
  }
  for (const name of fs.readdirSync(path)) {
    insist(lock.test(name) || receipt.test(name) || name === ".sweep");
    fs.unlinkSync(join(path, name));
  }
  fs.rmdirSync(path);
  sync(parent);
}

/** @public Internal migration candidate. No public command selects it. */
export function migrateReceipts(root: string): void {
  const limit = deadline({ timeout: 20000, min: 5, max: 25 });
  try {
    locked(root + ".lock.sqlite", limit, () => {
      const parent = dirname(root);
      const prefix = basename(root) + ".exchange-";
      const names = fs.readdirSync(parent).filter((name) => name.startsWith(prefix));
      insist(names.length <= 1);
      const tag = names[0] ?? "";
      const path = join(parent, tag);
      const staged = tag ? fs.lstatSync(path) : undefined;
      const current = stat(root);
      const step = transition(
        !current ? "missing" : current.isDirectory() ? "directory" : "file",
        !staged ? "none" : staged.isDirectory() ? "directory" : "regular",
      );
      if (!step.ok) throw new Error(step.error);
      if (step.next === "open") {
        openReceipts(root, limit).close();
        return;
      }
      if (staged) {
        insist(
          pythonRegex(
            String.raw`^[0-9]+-[0-9]+-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\Z`,
          ).test(tag.slice(prefix.length)),
        );
        if (step.next === "resume") return resume(root, path, limit);
        insist(current !== undefined && tag.startsWith(prefix + identity(current) + "-"));
        revoke(path, tag);
      }
      insist(current !== undefined);
      resume(root, stop(root, current, limit), limit);
    });
  } catch (error) {
    throw new Error(root + ": " + String(error) + "; " + retry);
  }
}
