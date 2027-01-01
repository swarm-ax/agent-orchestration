import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { nodeRecordPorts } from "./node-record-ports.ts";

void test("review history includes the selection at the cutoff but excludes the next microsecond", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "review-clock-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const path = join(cwd, "ledger.jsonl");
  const item = { repo: "demo", ref: "PR-1" };
  const now = "2026-12-25T10:00:00.000001Z";
  const row = {
    ...item,
    ts: now,
    event: "select",
    role: "implementer",
    run_id: "impl",
    provider: "pool-a",
    model: "engine-a",
    effort: "high",
    complexity: "standard",
    risk: "high",
  };
  writeFileSync(path, JSON.stringify(row) + "\n");
  const emitted: string[] = [];
  const ports = (at: string, catalog?: string) =>
    nodeRecordPorts(
      {
        path,
        now: at,
        record: { ...item, implementer: row.model },
        aliases: new Map(),
        selfLimit: 2,
        options: {},
        adjudicate: false,
        coordinates: { base: null, head: null },
      },
      {
        a: { catalog },
        cwd,
        repoDir: cwd,
        repo: item.repo,
        env: { HOME: cwd },
        assets: { map: new Map(), text: "" },
        print: (line) => {
          emitted.push(line);
        },
        retry: () => "retry",
      },
    );
  const context = (at: string) => ports(at).turn.historyContext();
  assert.deepEqual(context("2026-12-25T10:00:00Z"), {});
  assert.deepEqual(context(now), {
    implementer_run: "impl",
    implementer_effort: "high",
    risk: "high",
    complexity: "standard",
  });
  // A catalog that fails to load may not drop the inherited risk: the call goes to Python.
  const missing = ports(now, join(cwd, "missing.yaml"));
  assert.throws(
    () => missing.turn.historyContext(),
    (error: Error) => error.message.includes("cannot read"),
  );
  missing.accepted?.();
  assert.deepEqual(emitted, []);
});
