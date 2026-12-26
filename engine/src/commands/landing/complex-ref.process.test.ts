import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { accepted, rejected, target } from "./complex-ref.test.ts";
import { landCheckCmd } from "./entry-p9b.ts";
import { cleanRow, makeRepoFixture, runPy } from "./node-compositor-fixture.test.ts";

void test("land-check reads unrelated history natively and hands uncertain rows to Python intact", (t) => {
  const fx = makeRepoFixture("## Orchestration\n- Repo-name: demo\n- Land: squash merge\n");
  t.after(() => rmSync(fx.dir, { recursive: true, force: true }));
  const { repo, base, head, env } = fx;
  const adapter = join(fx.dir, "adapter");
  const range = {
    repo: "github.com/org/demo",
    target,
    base,
    head,
    base_ref: "main",
    draft: false,
    merge_queue: false,
  };
  writeFileSync(adapter, `#!/bin/sh\ncat >/dev/null\necho '${JSON.stringify(range)}'\n`, {
    mode: 0o755,
  });
  const args = [
    "--ref",
    target,
    "--target",
    target,
    "--risk",
    "low",
    "--repo-dir",
    repo,
    "--adapter",
    adapter,
    "--assets",
    fx.assets,
  ];
  const clean = cleanRow(target, base, head, "rev");
  function compare(rows: Record<string, unknown>[], native: boolean, key: string) {
    const before = [...rows, clean].map((r) => JSON.stringify(r) + "\n").join("");
    const ledger = join(fx.dir, key + ".jsonl");
    const receipt = join(fx.dir, key + ".json");
    const argv = [...args, "--ledger", ledger, "--write-receipt", receipt];
    writeFileSync(ledger, before);
    const result = landCheckCmd(argv, { cwd: repo, env });
    assert.equal(result.status, native ? "handled" : "defer", JSON.stringify({ rows, result }));
    if (result.status === "defer") {
      assert.equal(readFileSync(ledger, "utf8"), before);
      assert.ok(!existsSync(receipt));
    }
    const decision = () =>
      (JSON.parse(readFileSync(receipt, "utf8")) as Record<string, unknown>).decision;
    const actual = result.status === "handled" ? result : runPy(argv, repo, env);
    assert.ok([0, 3].includes(actual.exitCode), actual.stderr);
    const observed = actual.exitCode === 0 ? decision() : null;
    rmSync(receipt, { force: true });
    writeFileSync(ledger, before);
    const expected = runPy(argv, repo, env);
    assert.equal(actual.exitCode, expected.exitCode, expected.stdout);
    assert.equal(actual.stdout, expected.stdout);
    assert.equal(actual.stderr, expected.stderr);
    if (native) assert.equal(expected.exitCode, 0, expected.stdout);
    if (expected.exitCode === 0) assert.equal(observed, decision());
  }
  compare(
    accepted.map((r) => ({ ...r, base, head })),
    true,
    "history",
  );
  for (const [i, r] of rejected.entries()) {
    const row =
      r.event === "review-round"
        ? { ...clean, ...r, result: "findings", findings: { correctness: 1 } }
        : r;
    compare([row], false, String(i));
  }
});
