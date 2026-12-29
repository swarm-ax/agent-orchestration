// The lineage store holds clock readings as binary integers, which no text mask reaches.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

/**
 * A written SQLite file as its schema and rows, with each integer in a `*_ms` column inside the run's own
 * window masked and the rows of a table sorted. `text` is a `tree` entry; one that holds no database is returned unchanged.
 */
export function lineageDump(
  text: string,
  ran: { start: number; exactStart?: number; end: number },
): string {
  const at = text.indexOf("SQLite format 3");
  if (at === -1) return text;
  const dir = mkdtempSync(join(tmpdir(), "ao-lineage-dump-"));
  try {
    const copy = join(dir, "copy.db");
    writeFileSync(copy, Buffer.from(text.slice(at), "latin1"));
    const db = new DatabaseSync(copy);
    try {
      const schema = db.prepare("SELECT type, name, sql FROM sqlite_master ORDER BY name").all();
      const tables = schema
        .filter((entry) => entry.type === "table")
        .map(({ name }) => {
          const rows = db.prepare(`SELECT * FROM "${String(name)}"`).all();
          const masked = rows.map((row) =>
            Object.fromEntries(
              Object.entries(row).map(([column, value]) => {
                const own =
                  column.endsWith("_ms") &&
                  typeof value === "number" &&
                  Number.isInteger(value) &&
                  value >= (ran.exactStart ?? ran.start) &&
                  value <= ran.end;
                // No stored value is an object with this key, so a mask never equals stored data.
                return [column, own ? { $masked_ms: true } : value];
              }),
            ),
          );
          return [name, masked.map((row) => JSON.stringify(row)).sort()];
        });
      const version = db.prepare("PRAGMA user_version").get();
      return text.slice(0, at) + JSON.stringify({ version, schema, tables });
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
