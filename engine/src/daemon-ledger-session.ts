import { lstatSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

import {
  SessionFallback,
  checkOrder,
  discoverFiles,
  fb,
  isPrivate,
  mapError,
  parseSegment,
  readPointer,
  scanTails,
  sliceRow,
  statStamp,
  verifyFilesExact,
  type CandidateRow,
  type FallbackReply,
  type MetaRow,
  type Ptr,
  type SegmentRow,
  type TailState,
} from "./daemon-ledger-tail.ts";
import { boot, type Boot } from "./index-store/boot.ts";
import { revision, type Manifest } from "./index-store/cursor.ts";
import { decode, points } from "./projection/fold.ts";
import { count, digest } from "./projection/sqlite.ts";

const MAX_CANDIDATES = 16_384;
const MAX_CANDIDATE_BYTES = 8_000_000;

export type { FallbackReply };
type BaseOk = {
  status: "ok";
  generation: string;
  revision: string;
  scanned: number;
  bytes: number;
  total: number;
};
export type RefOk = BaseOk & { rows: CandidateRow[] };
export type UsageOk = BaseOk & { recorded: string[]; identities: string[] };
type Session = {
  cacheDir: string;
  dbPath: string;
  generation: string;
  boot: Boot;
  db: DatabaseSync;
  dbStamp: string;
  meta: MetaRow;
  segments: SegmentRow[];
  stmts: { ref: StatementSync; usage: StatementSync; identity: StatementSync };
  lastUsed: number;
};
export type LedgerQueryParams = {
  ledger: string;
  cacheDir: string;
  files?: Manifest;
  boot?: Boot;
};
export type DaemonLedgerOptions = {
  maxSessions?: number;
  idleMs?: number;
  env?: NodeJS.ProcessEnv;
  boot?: () => Boot | null;
  onPhase?: (phase: "after_load" | "after_exec", dbPath: string) => void;
};

const sameBoot = (a: Boot, b: Boot): boolean => a.kind === b.kind && a.value === b.value;
const walActive = (p: string) =>
  ["-wal", "-shm", "-journal"].some(
    (s) => lstatSync(p + s, { throwIfNoEntry: false }) !== undefined,
  );

function openImmutable(dbPath: string): { db: DatabaseSync; dbStamp: string } {
  const s = lstatSync(dbPath, { throwIfNoEntry: false });
  if (!s) throw new SessionFallback("no_index");
  if (!isPrivate(s, false)) throw new SessionFallback("unsafe_cache");
  if (walActive(dbPath)) throw new SessionFallback("wal_active");
  const dbStamp = statStamp(dbPath);
  if (dbStamp === undefined) throw new SessionFallback("no_index");
  const uri = pathToFileURL(dbPath);
  uri.searchParams.set("immutable", "1");
  return { db: new DatabaseSync(uri.href, { readOnly: true }), dbStamp };
}

function loadState(
  db: DatabaseSync,
  ledger: string,
  ptr: Ptr,
): { meta: MetaRow; segments: SegmentRow[] } {
  const row = db.prepare("SELECT * FROM meta WHERE singleton=1").get();
  if (
    !row ||
    row.schema !== 1 ||
    row.ledger !== ledger ||
    row.generation !== ptr.generation ||
    row.boot_kind !== ptr.boot.kind ||
    row.boot_value !== ptr.boot.value ||
    typeof row.revision !== "string"
  )
    throw new SessionFallback("corrupt");
  const meta: MetaRow = {
    order_identity: typeof row.order_identity === "string" ? row.order_identity : null,
    order_offset: count(row.order_offset),
    order_anchor: typeof row.order_anchor === "string" ? row.order_anchor : null,
    usage_count: count(row.usage_count),
    revision: row.revision,
  };
  const segments = db
    .prepare("SELECT * FROM segments ORDER BY stream,ordinal")
    .all()
    .map((seg) => parseSegment(seg, ledger));
  const previous: Manifest = segments.map((s) => ({
    suffix: s.path.slice(ledger.length),
    dev: s.dev,
    ino: s.ino,
    size: s.offset,
    stamp: s.source_stamp,
  }));
  const total = segments.reduce((sum, s) => count(sum + s.usage_count), 0);
  if (meta.order_identity !== null) {
    const [dev, ino, ...stamp] = meta.order_identity.split(":");
    if (dev === undefined || ino === undefined) throw new SessionFallback("corrupt");
    previous.push({
      suffix: ".order",
      dev,
      ino,
      size: meta.order_offset,
      stamp: stamp.join(":"),
    });
  }
  if (meta.revision !== revision(previous) || total !== meta.usage_count)
    throw new SessionFallback("corrupt");
  return { meta, segments };
}

function refReply(
  ledger: string,
  files: Manifest,
  session: Session,
  key: string | null,
  tail: TailState,
): RefOk {
  let rem = MAX_CANDIDATE_BYTES;
  const rows: CandidateRow[] = [];
  const dbRows = session.stmts.ref.all(key);
  if (dbRows.length > MAX_CANDIDATES) throw new SessionFallback("too_many_candidates");
  for (const row of dbRows) {
    if ((rem -= count(row.byte_len)) < 0) throw new SessionFallback("too_many_candidates");
    const { source, start, bytes } = sliceRow(ledger, tail, row);
    rows.push({
      index: source.index,
      start,
      bytes: bytes.toString("base64"),
      position: count(source.base + count(row.line)),
    });
  }
  for (const row of tail.rows) {
    if (rows.length >= MAX_CANDIDATES || (rem -= Buffer.byteLength(row.bytes, "base64")) < 0)
      throw new SessionFallback("too_many_candidates");
    rows.push(row);
  }
  rows.sort((a, b) => a.position - b.position);
  return {
    status: "ok",
    generation: session.generation,
    revision: revision(files),
    scanned: tail.scanned,
    bytes: tail.bytes,
    total: tail.total,
    rows,
  };
}

function usageReply(
  ledger: string,
  files: Manifest,
  session: Session,
  keys: string[],
  ids: string[],
  tail: TailState,
): UsageOk {
  const recorded = [...new Set(keys)].filter(
    (key) =>
      tail.usageKeys.has(key) ||
      session.stmts.usage.all(digest(key)).some((row) => {
        const entry = decode(sliceRow(ledger, tail, row).bytes.toString("utf8"));
        if (entry?.event !== "usage") throw new SessionFallback("corrupt");
        return entry.run_key === key;
      }),
  );
  const identities = [...new Set(ids)].filter(
    (id) => tail.identities.has(id) || Boolean(session.stmts.identity.get(id)),
  );
  return {
    status: "ok",
    generation: session.generation,
    revision: revision(files),
    scanned: tail.scanned,
    bytes: tail.bytes,
    total: tail.total,
    recorded,
    identities,
  };
}

export class DaemonLedgerSessions {
  private readonly sessions = new Map<string, Session>();
  private readonly maxSessions: number;
  private readonly idleMs: number;
  private readonly env: NodeJS.ProcessEnv;
  private readonly hostBoot: Boot | null;
  private readonly onPhase: DaemonLedgerOptions["onPhase"];

  constructor(options: DaemonLedgerOptions = {}) {
    const cap = options.maxSessions ?? 16;
    if (!Number.isSafeInteger(cap) || cap < 1 || cap > 256)
      throw new Error("Invalid ledger session cap");
    this.maxSessions = cap;
    this.idleMs = options.idleMs ?? 5 * 60_000;
    this.env = options.env ?? process.env;
    this.hostBoot = (options.boot ?? boot)();
    this.onPhase = options.onPhase;
  }

  get size(): number {
    return this.sessions.size;
  }

  private drop(ledger: string): void {
    const existing = this.sessions.get(ledger);
    if (!existing) return;
    this.sessions.delete(ledger);
    existing.db.close();
  }

  private acquire(ledger: string, cacheDir: string, ptr: Ptr, now: number): Session {
    const existing = this.sessions.get(ledger);
    if (existing) {
      const fresh =
        existing.cacheDir === cacheDir &&
        existing.generation === ptr.generation &&
        sameBoot(existing.boot, ptr.boot) &&
        !walActive(existing.dbPath) &&
        statStamp(existing.dbPath) === existing.dbStamp;
      if (fresh) {
        existing.lastUsed = now;
        this.sessions.delete(ledger);
        this.sessions.set(ledger, existing);
        return existing;
      }
      this.drop(ledger);
    }
    const dbPath = join(cacheDir, `${ptr.generation}.sqlite`);
    const { db, dbStamp } = openImmutable(dbPath);
    try {
      const { meta, segments } = loadState(db, ledger, ptr);
      const stmts = {
        ref: db.prepare(`${points.ref} LIMIT ${MAX_CANDIDATES + 1}`),
        usage: db.prepare(points.usage),
        identity: db.prepare(points.identity),
      };
      this.onPhase?.("after_load", dbPath);
      if (walActive(dbPath) || statStamp(dbPath) !== dbStamp) throw new SessionFallback("stale");
      const session: Session = {
        cacheDir,
        dbPath,
        generation: ptr.generation,
        boot: ptr.boot,
        db,
        dbStamp,
        meta,
        segments,
        stmts,
        lastUsed: now,
      };
      this.sessions.set(ledger, session);
      while (this.sessions.size > this.maxSessions) {
        const oldest = this.sessions.keys().next().value;
        if (oldest !== undefined) this.drop(oldest);
      }
      return session;
    } catch (error) {
      db.close();
      throw error;
    }
  }

  private run<T>(
    params: LedgerQueryParams,
    exec: (s: Session, files: Manifest) => T,
  ): T | FallbackReply {
    if (this.env.AO_LEDGER_INDEX === "0" || this.env.AO_NO_DAEMON === "1") return fb("disabled");
    const now = Date.now();
    for (const [k, s] of this.sessions) if (now - s.lastUsed >= this.idleMs) this.drop(k);
    if (!this.hostBoot) return fb("boot_mismatch");
    if (params.boot && !sameBoot(params.boot, this.hostBoot)) return fb("boot_mismatch");
    let session: Session | undefined;
    try {
      const { ptr, stamp: ptrStamp } = readPointer(params.cacheDir);
      if (!sameBoot(ptr.boot, this.hostBoot)) return fb("boot_mismatch");
      const files = params.files ?? discoverFiles(params.ledger);
      verifyFilesExact(params.ledger, files);
      session = this.acquire(params.ledger, params.cacheDir, ptr, now);
      checkOrder(params.ledger, files, session.meta);
      const result = exec(session, files);
      this.onPhase?.("after_exec", session.dbPath);
      verifyFilesExact(params.ledger, files);
      if (
        walActive(session.dbPath) ||
        statStamp(session.dbPath) !== session.dbStamp ||
        statStamp(join(params.cacheDir, "current")) !== ptrStamp
      ) {
        this.drop(params.ledger);
        return fb("stale");
      }
      return result;
    } catch (error) {
      if (session) this.drop(params.ledger);
      return mapError(error);
    }
  }

  ref(params: LedgerQueryParams & { key: string | null }): RefOk | FallbackReply {
    return this.run(params, (s, files) =>
      refReply(
        params.ledger,
        files,
        s,
        params.key,
        scanTails(params.ledger, files, s.segments, s.meta.usage_count, params.key),
      ),
    );
  }

  usage(
    params: LedgerQueryParams & { keys: string[]; identities?: string[] },
  ): UsageOk | FallbackReply {
    return this.run(params, (s, files) =>
      usageReply(
        params.ledger,
        files,
        s,
        params.keys,
        params.identities ?? [],
        scanTails(params.ledger, files, s.segments, s.meta.usage_count),
      ),
    );
  }

  close(ledger?: string): number {
    if (ledger !== undefined) {
      const had = this.sessions.has(ledger);
      this.drop(ledger);
      return had ? 1 : 0;
    }
    const closed = this.sessions.size;
    for (const s of this.sessions.values()) s.db.close();
    this.sessions.clear();
    return closed;
  }
}
