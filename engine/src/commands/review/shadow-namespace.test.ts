import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { refRows } from "./ref-rows.ts";
import { reviewAuthorRuns } from "./turn-hooks.ts";

for (const project of [undefined, "command-project"]) {
  for (const reader of ["checkout", "author"]) {
    void test(`${reader} does not use a candidate repo as namespace (project ${String(project)})`, () => {
      const dir = mkdtempSync(join(tmpdir(), "shadow-namespace-"));
      try {
        const path = join(dir, "ledger.jsonl");
        const row = {
          event: "self-review",
          repo: "foreign",
          ref: "PR-12",
          run_id: "foreign-run",
          head: "a".repeat(40),
        };
        writeFileSync(path, `${JSON.stringify(row)}\n`);
        let selected: unknown;
        const shadowMatch = (
          _row: unknown,
          _admitted: boolean,
          _reader: string,
          namespace?: unknown,
        ) => {
          selected = project ?? namespace;
          return false;
        };
        if (reader === "checkout") refRows(path, "PR-12", new Set(), dir, { shadowMatch });
        else reviewAuthorRuns(path, "PR-12", new Set(["local"]), new Map(), { shadowMatch });
        assert.equal(selected, project);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }
}
