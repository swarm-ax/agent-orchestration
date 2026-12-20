import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";

import { parseTable } from "./boundary.ts";
import { mergePlanState, nextClock, normalizeRelativePath } from "./crdt.ts";
import type { PlanState } from "./crdt.ts";
import { openCatalog, transaction } from "./database.ts";
import { readStable, replaceChecked, scanDirectory } from "./files.ts";
import type { IndexedEntry, ReadBytes } from "./files.ts";
import { computeGraphDepth } from "./graph.ts";
import { digest, importTable, renderTable, tableDigest } from "./projection.ts";
import type { ProjectionStatus } from "./projection.ts";

type Pending = { base: string; target: string; digest: string };
type Snapshot = {
  order: string[];
  state: PlanState;
  digest: string;
  pending?: Pending;
  rollback?: string;
};

function fileName(input: string): string {
  const name = normalizeRelativePath(input);
  if (!name.endsWith(".md") || ["/", "\\", "\0"].some((char) => name.includes(char)))
    throw new Error("Expected a Markdown file name");
  return name;
}

function deferred(lastDigest: string, reason: string): ProjectionStatus {
  return { status: "deferred", digest: lastDigest, reason };
}

function synced(lastDigest: string): ProjectionStatus {
  return { status: "synced", digest: lastDigest };
}

function readTable(bytes: Buffer) {
  const table = parseTable(bytes);
  if (!table) throw new Error("No Items table inside Current state");
  return table;
}

function prepare(snapshot: Snapshot, table: ReturnType<typeof readTable>, base: string): Pending {
  const rendered = renderTable(table, snapshot.state);
  return { base, target: digest(rendered.bytes), digest: rendered.digest };
}

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class PlanCatalog {
  readonly root: string;
  readonly #db: DatabaseSync;
  readonly #readBytes: ReadBytes;
  readonly #afterReplace: (() => void) | undefined;

  constructor(
    root: string,
    databasePath: string,
    options: {
      busyTimeoutMs?: number;
      readBytes?: ReadBytes;
      afterReplace?: () => void;
    } = {},
  ) {
    this.root = realpathSync(root);
    this.#db = openCatalog(databasePath, this.root, options.busyTimeoutMs ?? 5000);
    this.#readBytes = options.readBytes ?? readFileSync;
    this.#afterReplace = options.afterReplace;
  }

  close(): void {
    this.#db.close();
  }

  scan(): IndexedEntry[] {
    return transaction(this.#db, () => scanDirectory(this.#db, this.root, this.#readBytes));
  }

  state(input: string): PlanState | undefined {
    return this.#get(fileName(input))?.state;
  }

  graph(input: string): ReturnType<typeof computeGraphDepth> | undefined {
    const snapshot = this.#get(fileName(input));
    return snapshot && computeGraphDepth(snapshot.state, snapshot.order);
  }

  #get(name: string): Snapshot | undefined {
    const row = this.#db.prepare("SELECT snapshot FROM plans WHERE name = ?").get(name);
    return row === undefined ? undefined : (JSON.parse(String(row.snapshot)) as Snapshot);
  }

  #write(name: string, snapshot: Snapshot): void {
    this.#db
      .prepare(
        "INSERT INTO plans(name, snapshot) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET snapshot = excluded.snapshot",
      )
      .run(name, JSON.stringify(snapshot));
  }

  #stage(name: string, delta?: PlanState): ProjectionStatus | undefined {
    const existing = this.#get(name);
    const known = existing?.digest ?? "";
    try {
      if (existing?.rollback !== undefined) return deferred(known, "Markdown rollback is active");
      const file = readStable(join(this.root, name), this.#readBytes);
      const table = readTable(file.bytes);
      const current = tableDigest(table);
      const full = digest(file.bytes);
      const snapshot = existing ?? {
        state: importTable(table, nextClock("markdown-import", 0)),
        order: [...table.rows.keys()],
        digest: current,
      };

      if (snapshot.pending?.digest === current) {
        snapshot.digest = snapshot.pending.digest;
        delete snapshot.pending;
      } else if (current !== snapshot.digest) {
        return deferred(known, "Markdown Items table diverged; reconcile before syncing");
      }

      if (delta !== undefined) snapshot.state = mergePlanState(snapshot.state, delta);
      snapshot.order = [...new Set([...table.rows.keys(), ...Object.keys(snapshot.state).sort()])];
      snapshot.pending = prepare(snapshot, table, full);
      if (snapshot.pending.target === full) {
        snapshot.digest = snapshot.pending.digest;
        delete snapshot.pending;
        this.#write(name, snapshot);
        return synced(snapshot.digest);
      }
      this.#write(name, snapshot);
      return undefined;
    } catch (error) {
      return deferred(known, reasonOf(error));
    }
  }

  #publish(name: string, snapshot: Snapshot): ProjectionStatus {
    const { pending } = snapshot;
    if (!pending) return deferred(snapshot.digest, "Projection intent changed; retry sync");
    const path = join(this.root, name);
    const file = readStable(path, this.#readBytes);
    const full = digest(file.bytes);
    if (full !== pending.target) {
      if (full !== pending.base)
        return deferred(snapshot.digest, "Markdown changed before projection; retry sync");
      const rendered = renderTable(readTable(file.bytes), snapshot.state);
      if (digest(rendered.bytes) !== pending.target || rendered.digest !== pending.digest)
        throw new Error("Projection no longer matches the stored intent");
      replaceChecked(path, file, rendered.bytes, this.#readBytes);
      this.#afterReplace?.();
      if (digest(readStable(path, this.#readBytes).bytes) !== pending.target)
        return deferred(snapshot.digest, "Markdown changed after projection replace");
    }
    snapshot.digest = pending.digest;
    delete snapshot.pending;
    this.#write(name, snapshot);
    return synced(snapshot.digest);
  }

  #apply(name: string, delta?: PlanState): ProjectionStatus {
    try {
      const staged = transaction(this.#db, () => this.#stage(name, delta));
      if (staged) return staged;
      return transaction(this.#db, () => {
        const snapshot = this.#get(name);
        if (!snapshot) return deferred("", "Projection state missing; retry sync");
        if (snapshot.rollback !== undefined)
          return deferred(snapshot.digest, "Markdown rollback is active");
        if (!snapshot.pending)
          return (
            this.#stage(name) ?? deferred(snapshot.digest, "Projection staged again; retry sync")
          );
        return this.#publish(name, snapshot);
      });
    } catch (error) {
      return deferred(this.#get(name)?.digest ?? "", reasonOf(error));
    }
  }

  sync(input: string): ProjectionStatus {
    return this.#apply(fileName(input));
  }

  update(input: string, delta: PlanState): ProjectionStatus {
    return this.#apply(fileName(input), delta);
  }

  enterMarkdownRollback(input: string): ProjectionStatus {
    const name = fileName(input);
    try {
      return transaction(this.#db, () => {
        const snapshot = this.#get(name);
        if (!snapshot)
          return deferred("", "Synchronize the plan before entering Markdown rollback");
        if (snapshot.rollback !== undefined)
          return deferred(snapshot.digest, "Markdown rollback is active");
        const { bytes } = readStable(join(this.root, name), this.#readBytes);
        if (snapshot.pending || tableDigest(readTable(bytes)) !== snapshot.digest)
          return deferred(
            snapshot.digest,
            "Synchronize the plan before entering Markdown rollback",
          );
        snapshot.rollback = digest(bytes);
        this.#write(name, snapshot);
        return deferred(snapshot.digest, "Markdown rollback is active");
      });
    } catch (error) {
      return deferred(this.#get(name)?.digest ?? "", reasonOf(error));
    }
  }

  resumeStructured(input: string): ProjectionStatus {
    const name = fileName(input);
    try {
      const result = transaction(this.#db, () => {
        const snapshot = this.#get(name);
        if (snapshot?.rollback === undefined) return undefined;
        const { bytes } = readStable(join(this.root, name), this.#readBytes);
        if (digest(bytes) !== snapshot.rollback)
          return deferred(
            snapshot.digest,
            "Markdown changed during rollback; reconcile before enabling structured mode",
          );
        delete snapshot.rollback;
        this.#write(name, snapshot);
        return undefined;
      });
      return result ?? this.sync(name);
    } catch (error) {
      return deferred(this.#get(name)?.digest ?? "", reasonOf(error));
    }
  }
}
