const pad = (value: number): string => String(value).padStart(2, "0");

/** Python's `datetime.isoformat(timespec="seconds")` for a fixed UTC offset given in minutes. */
export function stamp(millis: number, offset: number): string {
  const local = new Date(Math.floor(millis / 1000) * 1000 + offset * 60000).toISOString();
  const minutes = Math.abs(offset);
  return `${local.slice(0, 19)}${offset < 0 ? "-" : "+"}${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
}

export type Json = null | boolean | number | string | { [key: string]: Json };

/** `json.dumps(value)` (optionally `sort_keys`) for the ASCII-only values a lease holds. */
export function pyJson(value: Json, sorted: boolean): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  const keys = sorted ? Object.keys(value).sort() : Object.keys(value);
  const rows = keys.map((key) => `${JSON.stringify(key)}: ${pyJson(value[key] ?? null, sorted)}`);
  return `{${rows.join(", ")}}`;
}
