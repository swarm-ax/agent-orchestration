import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { landCheckCmd } from "./entry-p9b.ts";
import { cleanRow, makeRepoFixture, runPy } from "./node-compositor-fixture.test.ts";

const target = "github.com/org/demo#7";
type Row = Record<string, unknown>;
function fixture(t: TestContext, limit?: number, policy = false) {
  const options =
    policy && limit !== undefined
      ? '- Review-options: {"max_rounds": ' + String(limit) + "}\n"
      : "";
  const fx = makeRepoFixture(
    "## Orchestration\n- Repo-name: demo\n- Land: squash merge\n" + options,
  );
  t.after(() => rmSync(fx.dir, { recursive: true, force: true }));
  const { repo, dir, base, head, assets, env } = fx;
  if (limit !== undefined && !policy)
    writeFileSync(
      assets,
      "preferences:\n  review:\n    cross_family_high_risk: false\n    max_rounds: " +
        String(limit) +
        "\n",
    );
  const state = join(dir, "state.json"),
    ledger = join(dir, "ledger.jsonl"),
    receipt = join(dir, "receipt");
  writeFileSync(
    state,
    JSON.stringify({
      repo: "github.com/org/demo",
      target,
      base,
      head,
      base_ref: "main",
      draft: false,
      merge_queue: false,
    }),
  );
  const args = [
    "--target",
    target,
    "--ref",
    target,
    "--repo-dir",
    repo,
    "--risk",
    "low",
    "--forge-state",
    state,
    "--ledger",
    ledger,
    "--assets",
    assets,
    "--write-receipt",
    receipt,
  ];
  function round(run: string, findings = false) {
    const clean = cleanRow(target, base, head, run);
    return findings
      ? { ...clean, result: "findings", finding_classes: { "false-pass": 1 } }
      : clean;
  }
  function compare(rows: Row[], native = false, overlap?: string, code = native ? 0 : 3) {
    const before = rows.map((r) => JSON.stringify(r) + "\n").join("");
    writeFileSync(ledger, before);
    const py = runPy(args, repo, env);
    assert.equal(py.exitCode, code, py.stdout + py.stderr);
    if (overlap !== undefined)
      assert.ok(py.stdout.includes("local plan " + overlap + " overlaps"), py.stdout);
    rmSync(receipt, { force: true });
    writeFileSync(ledger, before);
    const result = landCheckCmd(args, { cwd: repo, env });
    if (native) assert.deepEqual(result, { ...py, status: "handled" });
    else {
      assert.equal(result.status, "defer", JSON.stringify({ result, py }));
      assert.deepEqual(Object.keys(result).sort(), ["reason", "status"]);
      assert.equal(readFileSync(ledger, "utf8"), before);
      assert.ok(!existsSync(receipt));
    }
  }
  return { base, head, round, compare };
}
for (const ref of ["step-400", "EX-400", "400-widget"]) {
  for (const stored of [false, true]) {
    for (const findings of [false, true]) {
      void test(`same-base plan ${ref}, stored=${stored}, findings=${findings}`, (t) => {
        const { base, head, round, compare } = fixture(t);
        const ref_identity = stored
          ? { version: 1, kind: "local", namespace: "demo", local_id: ref }
          : undefined;
        const plan = { repo: "demo", ref, base, head, ref_identity };
        compare([
          { ...plan, event: "implementation" },
          { ...round("local", findings), ...plan },
          round("own"),
        ]);
      });
    }
  }
}
for (const ref of ["step-400", "plan:step-400"]) {
  void test(`same-base plan under another repository name: ${ref}`, (t) => {
    const { base, head, round, compare } = fixture(t);
    const plan = { repo: "demo-fork", ref, base, head };
    compare(
      [{ ...plan, event: "implementation" }, { ...round("local"), ...plan }, round("own")],
      false,
      ref,
    );
  });
}
const unrelated = { repo: "demo", ref: "repo#400", event: "dispatch-check" };
for (const limit of [undefined, 2]) {
  for (const results of ["all clean", "all findings", "last clean"]) {
    void test(`ordinary review cap ${limit ?? 3}, ${results}`, (t) => {
      const { round, compare } = fixture(t, limit, results === "last clean");
      const n = limit ?? 3;
      const rows = Array.from({ length: results === "all clean" ? n + 1 : n }, (_, i) =>
        round(
          "run" + String(i),
          results === "all findings" || (results === "last clean" && i < n - 1),
        ),
      );
      compare([unrelated, ...rows], true, undefined, 3);
    });
  }
}
void test("uncharged repeated patches stay native below the cap", (t) => {
  const { round, compare } = fixture(t, 3);
  const first = { ...round("one"), patch_id: "p" };
  compare(
    [unrelated, first, { ...first, run_id: "two" }, { ...round("three"), patch_id: "q" }],
    true,
  );
});
