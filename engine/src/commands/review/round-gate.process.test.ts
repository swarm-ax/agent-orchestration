import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { makeBox, makeRepo, NOW, pinUuid, runPython } from "./cra5a-fixtures.process.test.ts";
import { runReviewRoundCommand } from "./review-round-cli.ts";

// Each trace starts from the same seed. All calls are native, including the hold and replay.
// A replay must append neither gate nor friction. A pass clears only its own pending key.
for (const ref of ["EX-7", "#42", "forge.example/acme/widget#42"]) {
  void test(
    "review gate files and decisions across verification, replay and resolution " + ref,
    (t) => {
      pinUuid(t);
      const { cwd, base, head } = makeRepo({ remote: "https://forge.example/acme/widget.git" });
      const { box, tsLedger, assets, env } = makeBox(
        "preferences: {evidence_store: {enabled: false}}\n",
      );
      const seed =
        ref === "#42"
          ? JSON.stringify({
              event: "review-round",
              repo: "other",
              ref,
              result: "clean",
              run_id: "foreign",
              ts: NOW,
            }) + "\n"
          : "";
      const report = join(box, "report.md");
      writeFileSync(report, "VERDICT: clean\nUNEXECUTED: regression matrix\n");
      const index = tsLedger + ".gates.json";
      const shared = [
        "--repo-dir",
        cwd,
        "--assets",
        assets,
        "--ledger",
        tsLedger,
        "--now",
        NOW,
        "--ref",
        ref,
        "--base",
        base,
        "--head",
        head,
        "--evidence",
        "checks:green",
      ];
      const gap = ["--run-id", "gap", "--from-report", report];
      const clean = ["--run-id", "clean", "--result", "clean"];
      const finding = ["--run-id", "finding", "--result", "findings", "--finding-class", "other"];
      const trace = (python: boolean) => {
        writeFileSync(tsLedger, seed);
        rmSync(index, { force: true });
        const steps = ref === "#42" ? [gap] : [gap, gap, clean, finding];
        return steps.map((step) => {
          const argv = [...shared, ...step];
          const result = python
            ? runPython(cwd, argv, env)
            : runReviewRoundCommand(argv, {
                cwd,
                env: { ...env, AO_NO_DAEMON: "0", AO_LINEAGE: "off", AO_ALLOW_PYTHON: "0" },
              });
          if ("status" in result) assert.equal(result.status, "handled", JSON.stringify(result));
          const { stdout, stderr } = result;
          return {
            rc: "rc" in result ? result.rc : result.exitCode,
            stdout,
            stderr,
            ledger: readFileSync(tsLedger, "utf8"),
            index: existsSync(index) ? readFileSync(index, "utf8") : null,
          };
        });
      };
      const expected = trace(true);
      const actual = trace(false);
      assert.deepEqual(actual, expected);
      assert.deepEqual(
        actual.map((step) => step.rc),
        ref === "#42" ? [3] : [3, 3, 0, 0],
      );
      assert.ok(actual[0]?.index?.includes('"inputs":null'));
      if (ref !== "#42") {
        assert.equal(actual[0]?.ledger, actual[1]?.ledger);
        assert.equal(actual[2]?.index, null);
        assert.ok(actual[2]?.ledger.includes("resolved-unclassified"));
        assert.ok(actual[3]?.index?.includes('"reason":"continue"'));
      }
    },
  );
}
