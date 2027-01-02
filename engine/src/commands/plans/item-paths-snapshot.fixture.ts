import { readdirSync, readFileSync, readlinkSync } from "node:fs";
import { join } from "node:path";

const isLock = (n: string): boolean =>
  [".sqlite", ".sqlite-wal", ".sqlite-shm", ".sqlite-journal"].some((s) => n.endsWith(`.lock${s}`));

/** Snapshots every other file and symlink with a 1-byte type tag (`0`=file, `1`=symlink) and raw bytes. */
export function snapshotOthers(
  dir: string,
  origReal: string,
  skipDirs: ReadonlySet<string> = new Set(),
): Record<string, Buffer> {
  const out: Record<string, Buffer> = {};
  const walk = (cur: string): void => {
    for (const e of readdirSync(cur, { withFileTypes: true })) {
      const full = join(cur, e.name);
      if (e.isDirectory()) {
        if (!skipDirs.has(full)) walk(full);
      } else if (e.isSymbolicLink() && full !== origReal)
        out[full] = Buffer.concat([Buffer.from([1]), readlinkSync(full, { encoding: "buffer" })]);
      else if (e.isFile() && !isLock(e.name) && full !== origReal)
        out[full] = Buffer.concat([Buffer.from([0]), readFileSync(full)]);
    }
  };
  walk(dir);
  return out;
}
