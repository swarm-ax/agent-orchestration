const pad = (value: number): string => String(value).padStart(2, "0");

/** Python's `datetime.isoformat(timespec="seconds")` for a fixed UTC offset given in minutes. */
export function stamp(millis: number, offset: number): string {
  const local = new Date(Math.floor(millis / 1000) * 1000 + offset * 60000).toISOString();
  const minutes = Math.abs(offset);
  return `${local.slice(0, 19)}${offset < 0 ? "-" : "+"}${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
}

type JsonValue = null | boolean | number | string;
export type JsonField = readonly [string, JsonValue];
export type LeaseView = Record<"owner" | "operation" | "acquired_at" | "expires_at", string> & {
  fingerprint: string | null;
};

/** `json.dumps(dict(fields))` (optionally `sort_keys`) for the ASCII-only values a lease holds. */
export function pyJson(fields: readonly JsonField[], sorted: boolean): string {
  const ordered = sorted ? [...fields].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)) : fields;
  const rows = ordered.map(([key, value]) => `${JSON.stringify(key)}: ${JSON.stringify(value)}`);
  return `{${rows.join(", ")}}`;
}

/** Sorted JSON for one lease record, keeping `fingerprint` only when present on disk. */
export function leaseJson(lease: LeaseView, tokenSha256: string, withFingerprint = true): string {
  const fields: JsonField[] = [
    ["acquired_at", lease.acquired_at],
    ["expires_at", lease.expires_at],
    ...(withFingerprint ? ([["fingerprint", lease.fingerprint]] as const) : []),
    ["operation", lease.operation],
    ["owner", lease.owner],
    ["token_sha256", tokenSha256],
  ];
  return pyJson(fields, true) + "\n";
}
