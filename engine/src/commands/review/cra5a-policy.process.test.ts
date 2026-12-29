import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import {
  ALIAS_CANON,
  makeBox,
  makeRepo,
  NOW,
  pinUuid,
  runPython,
} from "./cra5a-fixtures.process.test.ts";
import { runReviewRoundCommand } from "./review-round-cli.ts";

const field = "post_cap_fix_review";
const policy = (value: unknown) =>
  "## Orchestration\n- Repo-name: widget\n- Review-options: " +
  JSON.stringify({ [field]: value }) +
  "\n";

for (const source of ["assets", "checkout", "target"]) {
  for (const value of ["Once", "once ", 1, true, null, "never"]) {
    void test(`round and cap: ${source} ${field} = ${JSON.stringify(value)}`, (t) => {
      pinUuid(t);
      const { cwd, git } = makeRepo();
      const setting =
        source === "assets" ? `  review:\n    ${field}: ${JSON.stringify(value)}\n` : "";
      const { env, assets, pyLedger, tsLedger } = makeBox(ALIAS_CANON + setting);
      const file = join(cwd, "AGENTS.md");
      if (source !== "assets") writeFileSync(file, policy(value));
      if (source === "target") {
        git("commit", "-am", "target", "--allow-empty");
        git("update-ref", "refs/remotes/origin/main", "HEAD");
        git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
        writeFileSync(file, policy("never"));
        git("commit", "-am", "checkout", "--allow-empty");
      }
      for (const mode of [["--run-id", "r9"], ["--cap"]]) {
        const args = [
          "--ref",
          "github.com/acme/widget#42",
          ...mode,
          "--repo-dir",
          cwd,
          "--assets",
          assets,
          "--ledger",
          tsLedger,
          "--now",
          NOW,
        ];
        writeFileSync(tsLedger, "");
        writeFileSync(pyLedger, "");
        const py = runPython(
          cwd,
          args.map((v) => (v === tsLedger ? pyLedger : v)),
          env,
        );
        const expected = readFileSync(pyLedger, "utf8");
        const result = runReviewRoundCommand(args, { cwd, env: { ...env, AO_ALLOW_PYTHON: "0" } });
        assert.equal(result.status, "handled", JSON.stringify({ result, py }));
        assert.equal(result.exitCode, py.rc);
        assert.equal(result.stdout, py.stdout.replace(pyLedger, tsLedger));
        assert.equal(readFileSync(tsLedger, "utf8"), expected);
      }
    });
  }
}

for (const hours of ["1.0", "2147483648"]) {
  void test("unrepresentable continuation window " + hours, () => {
    const { cwd } = makeRepo();
    const { env, assets, tsLedger } = makeBox(
      "preferences:\n  history:\n    continuation_hours: " + hours + "\n",
    );
    const args = [
      "--ref",
      "github.com/acme/widget#42",
      "--run-id",
      "r9",
      "--repo-dir",
      cwd,
      "--assets",
      assets,
      "--ledger",
      tsLedger,
      "--now",
      NOW,
    ];
    assert.equal(runReviewRoundCommand(args, { cwd, env }).status, "defer");
    assert.equal(readFileSync(tsLedger, "utf8"), "");
  });
}
