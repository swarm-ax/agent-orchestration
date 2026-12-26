import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  listRecentPrLineage,
  openStateStore,
  pruneLineageIfDue,
  recordPrLineage,
} from "./entry.ts";

void test(
  "C11: the second process wins between the due check and BEGIN IMMEDIATE",
  { timeout: 30000 },
  (t) => {
    const dir = mkdtempSync(join(tmpdir(), "ao-prune-race-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const now = 200 * 86400000;
    const path = join(dir, "lineage.db");
    const store = openStateStore(path, { nowMs: 1 });
    try {
      let competed = false;
      const result = pruneLineageIfDue(
        {
          ...store,
          tx<T>(fn: Parameters<typeof store.tx<T>>[0]): T {
            // The parent has already observed an expired cursor. Wait for the other
            // process to commit before starting the parent's write transaction.
            const child = spawnSync(
              process.execPath,
              [
                "--input-type=module",
                "-e",
                `
 import {openStateStore,pruneLineageIfDue} from "${new URL("./entry.ts", import.meta.url).href}";
 const store=openStateStore(process.argv[1]);
 try {console.log(pruneLineageIfDue(store,Number(process.argv[2])).ran)}
 finally {store.close()}
 `,
                path,
                String(now),
              ],
              { timeout: 15000, encoding: "utf8" },
            );
            assert.equal(child.status, 0, child.stderr);
            assert.equal(child.stdout.trim(), "true");
            competed = true;
            recordPrLineage(store, {
              repo: "demo",
              prRef: "after-comp",
              lineageId: "lin-after-comp",
              depth: 0,
              closedHeadSha: "e".repeat(40),
              prodFiles: ["src/a.ts"],
              prodLoc: 1,
              linkedIssues: [],
              nowMs: 1,
            });
            return store.tx(fn);
          },
        },
        now,
      );
      assert.equal(competed, true);
      assert.equal(result.ran, false);
      assert.deepEqual(
        listRecentPrLineage(store, "demo", 0).map((r) => r.prRef),
        ["after-comp"],
      );
    } finally {
      store.close();
    }
  },
);
