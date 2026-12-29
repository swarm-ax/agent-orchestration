// CRA final audit P2-A, end to end: with an adapter and AO_DAEMON_STATE_STORE set, land-check is
// handled natively and a direct one-call merge closes the PR's lineage in that store.
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { landCheckCmd } from "./entry-p9b.ts";
import {
  appendRow,
  cleanRow,
  makeAdapter,
  makeRepoFixture,
} from "./node-compositor-fixture.test.ts";

for (const broken of [false, true]) {
  const title = broken ? "a broken store keeps the merge" : "the store records the closed head";
  void test(`one-call merge under AO_DAEMON_STATE_STORE: ${title}`, () => {
    const fx = makeRepoFixture("## Orchestration\n- Repo-name: demo\n- Land: squash merge\n");
    try {
      const target = "github.com/org/demo#7";
      const range = JSON.stringify({
        repo: "github.com/org/demo",
        target,
        base: fx.base,
        base_ref: "main",
        head: fx.head,
        draft: false,
        merge_queue: false,
      });
      const adapter = makeAdapter(
        join(fx.dir, "merge-adapter.py"),
        `op = req["operation"]\nif op == "read": print(${JSON.stringify(range)})\nelif op == "status": print('{"status":"not admitted"}')\nelif op == "merge": print(json.dumps({"status":"merged","sha":"${fx.head}"}))\nelse: sys.exit(2)`,
      );
      const ledger = join(fx.dir, "state/ledger.jsonl");
      appendRow(ledger, cleanRow(target, fx.base, fx.head, "rev-7"));
      const storeDir = join(fx.dir, "store");
      mkdirSync(storeDir, { mode: 0o700 });
      const store = join(storeDir, "daemon.sqlite");
      if (broken) writeFileSync(store, "corrupt", { mode: 0o600 });
      const got = landCheckCmd(
        [
          "--ref",
          target,
          "--target",
          target,
          "--risk",
          "low",
          "--repo-dir",
          fx.repo,
          "--adapter",
          adapter,
          "--assets",
          fx.assets,
          "--operation",
          "merge",
          "--ledger",
          ledger,
        ],
        { cwd: fx.repo, env: { ...fx.env, AO_DAEMON_STATE_STORE: store } },
      );
      assert.equal(got.status, "handled", JSON.stringify(got));
      assert.equal(got.exitCode, 0, JSON.stringify(got));
      assert.ok(got.stdout.split("\n").includes("merged"), got.stdout);
      if (broken) {
        assert.ok(got.stdout.includes("note: PR lineage not recorded"), got.stdout);
        assert.equal(readFileSync(store, "utf8"), "corrupt");
        return;
      }
      assert.ok(!got.stdout.includes("lineage not recorded"), got.stdout);
      const db = new DatabaseSync(store, { readOnly: true });
      try {
        assert.equal(
          db.prepare("SELECT closed_head_sha FROM pr_lineage").get()?.closed_head_sha,
          fx.head,
        );
      } finally {
        db.close();
      }
    } finally {
      rmSync(fx.dir, { recursive: true, force: true });
    }
  });
}
