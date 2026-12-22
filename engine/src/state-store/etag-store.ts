import {
  assertNonEmptyText,
  assertNonNegativeInt,
  readCount,
  readText,
  type StateReader,
  type StateStore,
} from "./store.ts";

export type PutEtagEntryInput = {
  readonly cacheKey: string;
  readonly etag: string;
  readonly body: string;
  readonly fetchedAtMs: number;
  readonly expiresAtMs: number | null;
  readonly updatedAtMs: number;
};

export type EtagEntry = PutEtagEntryInput & { readonly stale: boolean };

/** Expired entries remain available for conditional requests until explicitly removed or evicted. */
export function getEtagEntry(
  store: StateReader,
  cacheKey: string,
  nowMs = Date.now(),
): EtagEntry | undefined {
  assertNonEmptyText(cacheKey, "cacheKey");
  assertNonNegativeInt(nowMs, "nowMs");
  return store.read((db) => {
    const row = db.prepare("SELECT * FROM etag_cache WHERE cache_key = ?").get(cacheKey);
    if (row === undefined) return undefined;
    const expiresAtMs =
      row.expires_at_ms === null ? null : readCount(row.expires_at_ms, "expires_at_ms");
    return {
      cacheKey,
      etag: readText(row.etag, "etag"),
      body: readText(row.body, "body"),
      fetchedAtMs: readCount(row.fetched_at_ms, "fetched_at_ms"),
      expiresAtMs,
      updatedAtMs: readCount(row.updated_at_ms, "updated_at_ms"),
      stale: expiresAtMs !== null && nowMs >= expiresAtMs,
    };
  });
}

export function putEtagEntry(
  store: StateStore,
  entry: PutEtagEntryInput,
  options: { readonly maxEntries?: number } = {},
): void {
  const { cacheKey, etag, body, fetchedAtMs, expiresAtMs, updatedAtMs } = entry;
  const { maxEntries } = options;
  assertNonEmptyText(cacheKey, "cacheKey");
  assertNonEmptyText(etag, "etag");
  readText(body, "body");
  assertNonNegativeInt(fetchedAtMs, "fetchedAtMs");
  assertNonNegativeInt(updatedAtMs, "updatedAtMs");
  if (expiresAtMs !== null) assertNonNegativeInt(expiresAtMs, "expiresAtMs");
  if (maxEntries !== undefined) assertNonNegativeInt(maxEntries, "maxEntries");

  store.tx((db): unknown => {
    db.prepare(`
      INSERT INTO etag_cache(cache_key, etag, body, fetched_at_ms, expires_at_ms, updated_at_ms)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(cache_key) DO UPDATE SET
        etag = excluded.etag, body = excluded.body, fetched_at_ms = excluded.fetched_at_ms,
        expires_at_ms = excluded.expires_at_ms, updated_at_ms = excluded.updated_at_ms
    `).run(cacheKey, etag, body, fetchedAtMs, expiresAtMs, updatedAtMs);
    if (maxEntries === undefined) return undefined;
    db.prepare(`
      DELETE FROM etag_cache WHERE cache_key IN (
        SELECT cache_key FROM etag_cache ORDER BY updated_at_ms, cache_key
        LIMIT (SELECT max(count(*) - ?, 0) FROM etag_cache)
      )
    `).run(maxEntries);
    return undefined;
  });
}

export function deleteEtagEntry(store: StateStore, cacheKey: string): boolean {
  assertNonEmptyText(cacheKey, "cacheKey");
  return store.tx(
    (db) => db.prepare("DELETE FROM etag_cache WHERE cache_key = ?").run(cacheKey).changes === 1,
  );
}

export function pruneExpiredEtagEntries(store: StateStore, cutoffMs: number): number {
  assertNonNegativeInt(cutoffMs, "cutoffMs");
  return store.tx((db) =>
    readCount(
      db.prepare("DELETE FROM etag_cache WHERE expires_at_ms <= ?").run(cutoffMs).changes,
      "pruned ETag entries",
    ),
  );
}
