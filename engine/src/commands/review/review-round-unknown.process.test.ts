import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import test from "node:test";

import { parseReviewRoundWithHints } from "./review-round-unknown.ts";

const root = new URL("../../../../", import.meta.url).pathname;
const scripts = join(root, "skills/agent-orchestration/scripts");
const oracle = join(scripts, "orch.py");

await test("hidden review-round options are never suggested in did-you-mean hints", () => {
  const probe = spawnSync(
    "python3",
    [
      "-c",
      [
        "import argparse, json, sys",
        `sys.path.insert(0, ${JSON.stringify(scripts)})`,
        "import orch_cli, orch_core",
        "parser = orch_cli.build_parser(orch_core)",
        "sub = next(a.choices['review-round'] for a in parser._actions if isinstance(a, argparse._SubParsersAction))",
        "hidden = [f for a in sub._actions if a.help == argparse.SUPPRESS for f in a.option_strings]",
        "visible = [f for a in sub._actions if a.help != argparse.SUPPRESS for f in a.option_strings]",
        "print(json.dumps({'hidden': hidden, 'visible': visible}))",
      ].join("; "),
    ],
    { encoding: "utf8", timeout: 30_000 },
  );
  assert.equal(probe.status, 0, probe.stderr);
  const { hidden, visible } = JSON.parse(probe.stdout) as {
    hidden: string[];
    visible: string[];
  };
  assert.ok(hidden.length > 0);
  const hiddenSet = new Set(hidden);
  for (const flag of hidden) {
    // Drop the last character (or swap when that produces a valid prefix) to get an unknown flag.
    const typo = flag.length > 4 ? `${flag.slice(0, -2)}${flag.slice(-1)}` : `${flag}x`;
    if (hidden.includes(typo) || visible.includes(typo)) continue;
    const res = parseReviewRoundWithHints(["--ref", "PR-1", typo], { cwd: root, home: undefined });
    if (res.status === "defer") continue;
    assert.equal(res.status, "handled", `${flag} -> ${typo}`);
    const py = spawnSync("python3", [oracle, "review-round", "--ref", "PR-1", typo], {
      cwd: root,
      encoding: "utf8",
      timeout: 30_000,
    });
    assert.equal(res.exitCode, py.status, `${flag} -> ${typo}`);
    assert.equal(res.stderr, py.stderr, `${flag} -> ${typo}`);
    for (const h of hiddenSet) {
      assert.ok(!res.stderr.includes(`did you mean '${h}'`), `${typo} suggested hidden ${h}`);
    }
  }
});

await test("visible review-round options still match Python did-you-mean hints", () => {
  for (const typo of ["--rslt", "--bse", "--evidnce", "--revwer"]) {
    const res = parseReviewRoundWithHints(["--ref", "PR-1", typo], { cwd: root, home: undefined });
    assert.equal(res.status, "handled", typo);
    const py = spawnSync("python3", [oracle, "review-round", "--ref", "PR-1", typo], {
      cwd: root,
      encoding: "utf8",
      timeout: 30_000,
    });
    assert.equal(res.exitCode, py.status, typo);
    assert.equal(res.stderr, py.stderr, typo);
  }
});
