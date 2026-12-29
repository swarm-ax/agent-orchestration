// The lineage store holds clock readings as binary integers, which no text mask reaches.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

/**
 * A written SQLite file as its schema and rows, with each `*_ms` column inside the run's own window
 * masked. `text` is a `tree` entry; one that holds no database is returned unchanged.
 */
export function lineageDump(text: string, ran: { start: number; end: number }): string {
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
                  value >= ran.start &&
                  value <= ran.end;
                return [column, own ? "<ms>" : value];
              }),
            ),
          );
          return [name, masked];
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
