import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";

import { parseTable } from "./boundary.ts";
import type { Table } from "./boundary.ts";
import {
  emptyItem,
  liveThreads,
  mergePlanState,
  nextClock,
  normalizeRelativePath,
} from "./crdt.ts";
import type { Clock, PlanItem, PlanState } from "./crdt.ts";
import { openCatalog, transaction } from "./database.ts";
import { readStableRetry, replaceChecked, scanDirectory } from "./files.ts";
import type { IndexedEntry, ReadBytes } from "./files.ts";
import { computeGraphDepth } from "./graph.ts";
import { withPlanLock } from "./lock.ts";
import { digest, importTable, renderTable, tableDigest } from "./projection.ts";
import type { ProjectionStatus } from "./projection.ts";

type Pending = { base: string; target: string; digest: string; adopt?: true };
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

const conflict = "Markdown changed before commit; retry";

function tableKey(table: Table | undefined): string {
  return table ? tableDigest(table) : "";
}

const imported = nextClock("markdown-import", 0);

function initial(table: Table | undefined): Snapshot {
  return {
    state: table ? importTable(table, imported) : {},
    order: table ? [...table.rows.keys()] : [],
    digest: tableKey(table),
  };
}

function keep<R extends { value: string; clock: Clock }>(
  next: Record<string, R>,
  previous: Record<string, R>,
) {
  return Object.fromEntries(
    Object.entries(next).map(([key, register]) => {
      const old = Object.hasOwn(previous, key) ? previous[key] : undefined;
      if (!old && !register.value.trim()) return [key, { ...register, clock: imported }];
      return [key, old?.value === register.value ? old : register];
    }),
  );
}

// Keep the clock of each value a commit leaves unchanged, and give a cell it only adds empty
// the import clock, so a delta made before the commit still wins.
function rebase(next: PlanItem, previous: PlanItem = emptyItem()): PlanItem {
  const threads = (item: PlanItem) => JSON.stringify([...liveThreads(item)]);
  const same = threads(next) === threads(previous);
  return {
    ...next,
    fields: keep(next.fields as Record<string, { value: string; clock: Clock }>, previous.fields),
    customColumns: keep(next.customColumns, previous.customColumns),
    threadAdds: same ? previous.threadAdds : next.threadAdds,
    threadRemoves: same ? previous.threadRemoves : next.threadRemoves,
  };
}

function adopt(snapshot: Snapshot, table: Table | undefined): void {
  const next = table ? importTable(table, nextClock("markdown-commit", Date.now())) : {};
  snapshot.state = Object.fromEntries(
    Object.entries(next).map(([id, item]) => [
      id,
      rebase(item, Object.hasOwn(snapshot.state, id) ? snapshot.state[id] : undefined),
    ]),
  );
  snapshot.order = table ? [...table.rows.keys()] : [];
  snapshot.digest = tableKey(table);
}

// Finish a projection whose Markdown replace landed. A commit's table becomes the state only
// here, so a writer killed before its replace leaves no state behind.
function settle(snapshot: Snapshot, table: Table | undefined): boolean {
  const { pending } = snapshot;
  if (pending?.digest !== tableKey(table)) return false;
  if (pending.adopt) adopt(snapshot, table);
  snapshot.digest = pending.digest;
  delete snapshot.pending;
  return true;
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

  #stage(name: string, delta?: PlanState, resume = false): ProjectionStatus | undefined {
    const existing = this.#get(name);
    const known = existing?.digest ?? "";
    try {
      if (existing?.rollback !== undefined && !resume)
        return deferred(known, "Markdown rollback is active");
      const file = readStableRetry(join(this.root, name), this.#readBytes);
      const full = digest(file.bytes);
      if (existing?.rollback !== undefined && full !== existing.rollback)
        return deferred(
          known,
          "Markdown changed during rollback; reconcile before enabling structured mode",
        );
      const table = readTable(file.bytes);
      const current = tableDigest(table);
      const snapshot = existing ?? initial(table);

      if (!settle(snapshot, table) && current !== snapshot.digest)
        return deferred(known, "Markdown Items table diverged; reconcile before syncing");

      if (delta !== undefined) snapshot.state = mergePlanState(snapshot.state, delta);
      snapshot.order = [...new Set([...table.rows.keys(), ...Object.keys(snapshot.state).sort()])];
      snapshot.pending = prepare(snapshot, table, full);
      delete snapshot.rollback;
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
    const file = readStableRetry(path, this.#readBytes);
    const full = digest(file.bytes);
    if (full !== pending.target) {
      if (full !== pending.base)
        return deferred(snapshot.digest, "Markdown changed before projection; retry sync");
      const rendered = renderTable(readTable(file.bytes), snapshot.state);
      if (digest(rendered.bytes) !== pending.target || rendered.digest !== pending.digest)
        throw new Error("Projection no longer matches the stored intent");
      replaceChecked(path, file, rendered.bytes, this.#readBytes);
      this.#afterReplace?.();
      if (digest(readStableRetry(path, this.#readBytes).bytes) !== pending.target)
        return deferred(snapshot.digest, "Markdown changed after projection replace");
    }
    snapshot.digest = pending.digest;
    delete snapshot.pending;
    this.#write(name, snapshot);
    return synced(snapshot.digest);
  }

  #apply(name: string, delta?: PlanState, resume = false): ProjectionStatus {
    try {
      return withPlanLock(join(this.root, name), () => {
        const staged = transaction(this.#db, () => this.#stage(name, delta, resume));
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
    const path = join(this.root, name);
    try {
      return withPlanLock(path, () =>
        transaction(this.#db, () => {
          const snapshot = this.#get(name);
          if (!snapshot)
            return deferred("", "Synchronize the plan before entering Markdown rollback");
          const { bytes } = readStableRetry(path, this.#readBytes);
          const table = readTable(bytes);
          if (snapshot.rollback !== undefined)
            return deferred(snapshot.digest, "Markdown rollback is active");
          if (snapshot.pending || tableDigest(table) !== snapshot.digest)
            return deferred(
              snapshot.digest,
              "Synchronize the plan before entering Markdown rollback",
            );
          snapshot.rollback = digest(bytes);
          this.#write(name, snapshot);
          return deferred(snapshot.digest, "Markdown rollback is active");
        }),
      );
    } catch (error) {
      return deferred(this.#get(name)?.digest ?? "", reasonOf(error));
    }
  }

  resumeStructured(input: string): ProjectionStatus {
    return this.#apply(fileName(input), undefined, true);
  }

  commit(input: string, base: string, text: string): ProjectionStatus & { adopted?: true } {
    const name = fileName(input);
    const path = join(this.root, name);
    try {
      return withPlanLock(path, () => {
        const bytes = Buffer.from(text, "utf8");
        const pending: Pending = {
          base,
          target: digest(bytes),
          digest: tableKey(parseTable(bytes)),
          adopt: true,
        };
        let adopted = false;
        const file = transaction(this.#db, () => {
          const existing = this.#get(name);
          if (existing?.rollback !== undefined)
            return deferred(existing.digest, "Markdown rollback is active");
          const current = readStableRetry(path, this.#readBytes);
          if (digest(current.bytes) !== base) return deferred(existing?.digest ?? "", conflict);
          const before = parseTable(current.bytes);
          const snapshot = existing ?? initial(before);
          if (snapshot.pending && !settle(snapshot, before) && !snapshot.pending.adopt)
            return deferred(snapshot.digest, "Projection pending; run plan sync and retry");
          adopted = existing !== undefined && snapshot.digest !== tableKey(before);
          this.#write(name, { ...snapshot, pending });
          return current;
        });
        if ("status" in file) return file;
        try {
          replaceChecked(path, file, bytes, this.#readBytes);
        } catch (error) {
          if (reasonOf(error) !== "Markdown changed before projection replace") throw error;
          return deferred(this.#get(name)?.digest ?? "", conflict);
        }
        this.#afterReplace?.();
        return transaction(this.#db, () => {
          const snapshot = this.#get(name);
          const current = parseTable(readStableRetry(path, this.#readBytes).bytes);
          if (!snapshot || !settle(snapshot, current))
            return deferred(snapshot?.digest ?? "", "Markdown changed after commit; retry sync");
          this.#write(name, snapshot);
          return adopted ? { ...synced(snapshot.digest), adopted: true } : synced(snapshot.digest);
        });
      });
    } catch (error) {
      return deferred(this.#get(name)?.digest ?? "", reasonOf(error));
    }
  }
}
