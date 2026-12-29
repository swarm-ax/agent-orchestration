// The one place that resolves files beside the code; engine-paths.test.ts holds every other file to it.
// A checkout has them under `engine/`. The downloaded bundle is a single `.mjs` in the cache with none
// of them beside it, so a caller tests the file it gets, and takes skill files from skill-dir.ts.
import { fileURLToPath } from "node:url";

/** This code's own file: the bundle when bundled. */
export const MODULE_FILE = fileURLToPath(import.meta.url);

/** `path` relative to the checkout's `engine/`. */
export function engineFile(path: string): string {
  return fileURLToPath(new URL("../" + path, import.meta.url));
}
