import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { basename, dirname, join } from "node:path";

import { atomicExchange, scanLocks } from "./atomic-exchange.ts";
import { checkSidecars, openReceipts, requirePrivate, sync } from "./idempotency-database.ts";
import { refused, parseReceipt, type IdempotencyBackend } from "./idempotency-receipt.ts";
import { sqliteWithin } from "./idempotency-sqlite.ts";
import { deadline, locked, transaction, type Deadline } from "./index-store/locks.ts";
import { pythonRegex } from "./parity/regex.ts";

const stat = (path: string) => fs.lstatSync(path, { bigint: true, throwIfNoEntry: false });
const identity = (info: fs.BigIntStats) => String(info.dev) + "-" + String(info.ino);
const attemptName = pythonRegex(
  String.raw`^[0-9]+-([0-9]+)-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\Z`,
);
const lock = pythonRegex(String.raw`^(?:lock-[0-9a-f]{3}|\.sweep\.lock)\Z`);
const receipt = pythonRegex(String.raw`^[0-9a-f]{64}\.json\Z`);
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const retry =
  "action: keep the receipt directory intact. Use an engine and volume supporting atomic exchange with the same assets and retry the original command with the same key";
function insist(ok: boolean): asserts ok {
  if (!ok) throw new Error("ambiguous receipt migration");
}

type Row = { name: string; body: string; finished: number; written: number };

const same = "retry the original command with the same assets and key";
function budget(limit: Deadline, phase: string, count: number): void {
  if (performance.now() >= limit.end)
    throw new Error(
      phase +
        " deadline after listing " +
        count +
        " entries; action: check host load and volume availability, leave locks intact and " +
        same,
    );
}

export function writtenTick(ns: bigint): number {
  const value = Number(ns / 1000000n + (ns % 1000000n > 0n ? 1n : 0n));
  insist(Number.isSafeInteger(value));
  return value;
}

function inspect(dir: string, limit: Deadline, phase: string): Row[] {
  const info = fs.lstatSync(dir);
  insist(info.isDirectory() && info.uid === process.getuid?.() && (info.mode & 0o077) === 0);
  // Once the public name is a file, late waiters fail their inode check. Drain
  // every potentially admitted writer before taking a new directory listing.
  const locks = fs.readdirSync(dir).filter((name) => lock.test(name));
  const label = phase + " " + dir;
  budget(limit, label, locks.length);
  if (locks.length) {
    const probe = scanLocks(dir, locks, limit.end);
    budget(limit, label, locks.length);
    if (probe.code === "EBUSY")
      throw new Error(
        label + "/" + probe.message + " receipt lock busy; action: wait for the writer and " + same,
      );
    if (!probe.ok)
      throw new Error(
        label +
          " " +
          probe.code +
          " " +
          probe.message +
          (probe.kind === "unsupported" ? "; " + retry : ""),
      );
  }
  const rows: Row[] = [];
  for (const name of fs.readdirSync(dir)) {
    if (lock.test(name)) continue;
    const path = join(dir, name);
    try {
      const entry = fs.lstatSync(path);
      requirePrivate(entry);
      if (name === ".sweep" && entry.size === 0) continue;
    } catch {
      throw new Error("cannot read private receipt metadata at " + path);
    }
    if (!receipt.test(name))
      throw new Error(
        "ambiguous file " +
          path +
          "; action: stop writers and migrators for these assets, preserve a private copy and verify the reservation, fingerprint, ledger and effect. Quarantine only a confirmed orphan outside the attempt, then " +
          same,
      );
    try {
      const body = decoder.decode(fs.readFileSync(path));
      const finished = parseReceipt(body).result === undefined ? 0 : 1;
      // The first eligible v1 expiry tick is ceil(ns/1e6).
      const written = writtenTick(fs.lstatSync(path, { bigint: true }).mtimeNs);
      rows.push({ name: name.slice(0, 64), body, finished, written });
    } catch {
      throw new Error("cannot read a valid receipt at " + path);
    }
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

function stop(root: string, original: fs.BigIntStats, limit: Deadline): string {
  checkSidecars(root, false);
  const count = inspect(root, limit, "precheck").length;
  budget(limit, "exchange", count);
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
  const barrier = identity(fs.lstatSync(path, { bigint: true }));
  let cause = "";
  try {
    const result = atomicExchange(root, path, limit.end);
    cause =
      result.code + " " + result.message + (result.kind === "unsupported" ? "; " + retry : "");
  } catch (error) {
    // Extraction cleanup can throw even after renameat2 committed.
    cause = String(error);
  }
  const moved = fs.lstatSync(path, { bigint: true });
  const current = fs.lstatSync(root, { bigint: true });
  if (moved.isFile() && identity(moved) === barrier && identity(current) === identity(original)) {
    revoke(path, tag);
    budget(limit, "exchange", count);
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
    budget(limit, "publication", rows.length);
    fs.renameSync(path, root);
    sync(dirname(root));
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
}

function resume(root: string, path: string, inode: string, limit: Deadline): void {
  const parent = dirname(root);
  sync(parent);
  const tag = basename(path);
  const legacy = fs.lstatSync(path, { bigint: true });
  insist(String(legacy.ino) === inode && legacy.dev === fs.statSync(parent, { bigint: true }).dev);
  checkSidecars(root, false);
  const rows = inspect(path, limit, "drain");
  budget(limit, "import " + path, rows.length);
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
  budget(limit, "inclusion " + path, rows.length);
  for (const name of fs.readdirSync(path)) {
    insist(lock.test(name) || receipt.test(name) || name === ".sweep");
    fs.unlinkSync(join(path, name));
  }
  fs.rmdirSync(path);
  sync(parent);
}

/** Share one deadline between migration and reservation. */
export function migrateReceipts(root: string): IdempotencyBackend {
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
        // A mount can have a different device number after restart. Match
        // the persisted inode and the exact marker, and check the volume live.
        const inode = attemptName.exec(tag.slice(prefix.length))?.[1];
        insist(inode !== undefined);
        if (step.next === "resume") return resume(root, path, inode, limit);
        insist(
          current !== undefined &&
            String(current.ino) === inode &&
            current.dev === fs.statSync(parent, { bigint: true }).dev,
        );
        revoke(path, tag);
      }
      insist(current !== undefined);
      resume(root, stop(root, current, limit), String(current.ino), limit);
    });
  } catch (error) {
    const detail = String(error);
    if (!detail.includes("action: ")) budget(limit, "migration " + root, 0);
    throw new Error(
      root +
        ": " +
        detail +
        (detail.includes("action: ")
          ? ""
          : "; action: inspect the receipt store and preserve all originals before you " + same),
    );
  }
  budget(limit, "admission " + root, 0);
  return sqliteWithin(limit);
}

/** @public Post-cut CLI only. A migration failure must never defer to a legacy writer. */
export const postCutReceipts: IdempotencyBackend = (
  root,
  key,
  days,
  reservation,
  invoke,
  options,
) => {
  try {
    return migrateReceipts(root)(root, key, days, reservation, invoke, options);
  } catch (error) {
    return refused(String(error));
  }
};
