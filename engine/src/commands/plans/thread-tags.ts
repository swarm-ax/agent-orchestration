import { pythonRegex } from "../../parity/regex.ts";
import { deferNow } from "../shared/result.ts";

export const HARNESS_TAG = pythonRegex(String.raw`^[a-z0-9][a-z0-9._-]*\Z`);
// What `str(uuid.UUID(value)) == value` accepts.
export const SESSION_ID = pythonRegex(String.raw`^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\Z`);

/** The harness tags a row holds for its own threads (`_item_rows`). */
export function storedTags(raw: string, threads: readonly string[]): Map<string, string> {
  const tags = new Map<string, string>();
  if (raw === "") return tags;
  let stored: unknown;
  try {
    stored = JSON.parse(raw);
  } catch {
    // Python's reader takes `NaN` and friends, so an unread cell is not known to be empty.
    return deferNow("invalid Thread harnesses cell");
  }
  if (typeof stored !== "object" || stored === null || Array.isArray(stored)) return tags;
  const held = new Map<string, unknown>(Object.entries(stored));
  for (const id of threads) {
    const tag = held.get(id);
    if (typeof tag === "string" && HARNESS_TAG.test(tag)) tags.set(id, tag);
  }
  return tags;
}
