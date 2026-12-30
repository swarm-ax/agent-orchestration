import { pythonRegex } from "../../parity/regex.ts";
import { JsonDecodeError } from "../landing/forge/errors.ts";
import { isDict, pyJsonLoads } from "../landing/forge/py-json.ts";

export const HARNESS_TAG = pythonRegex(String.raw`^[a-z0-9][a-z0-9._-]*\Z`);
// What `str(uuid.UUID(value)) == value` accepts.
export const SESSION_ID = pythonRegex(String.raw`^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\Z`);

/** The harness tags a row holds for its own threads (`_item_rows`). */
export function storedTags(raw: string, threads: readonly string[]): Map<string, string> {
  const tags = new Map<string, string>();
  if (raw === "") return tags;
  let stored;
  try {
    stored = pyJsonLoads(raw, false, true);
  } catch (error) {
    if (error instanceof JsonDecodeError) return tags;
    throw error;
  }
  if (!isDict(stored)) return tags;
  for (const id of threads) {
    const tag = stored.get(id);
    if (typeof tag === "string" && HARNESS_TAG.test(tag)) tags.set(id, tag);
  }
  return tags;
}
