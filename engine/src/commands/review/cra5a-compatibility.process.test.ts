import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { makeBox, makeRepo, NOW, pinUuid, runPython } from "./cra5a-fixtures.process.test.ts";
import { runReviewRoundCommand } from "./review-round-cli.ts";

const ref = "github.com/acme/widget#42";
const wire = new URL("../../slice-router/wire-node.ts", import.meta.url);
const good = "- Skill-version: >=0.1.0";
const cases = {
  outdated: "- Skill-version: >=99.0.0",
  malformed: "- Skill-version: bad",
  incomplete: "- Skill-version: >=1.2",
  unbounded: "- Skill-version: 1.0.0",
  empty: "- Skill-version:",
  duplicate: good + "\n" + good,
  healthy: good,
  alternate: "- Skill-version: >=99.0.0",
  contained: "- Skill-version: >=99.0.0",
  redirect: "- Skill-version: >=99.0.0",
  invalid: "- Repo-name: ",
  options: '- Review-options: {"max_rounds": 2}',
  repeated: "- Repo-name: demo\n- Repo-name: other",
};

function target(
  name: string,
  declaration: string,
  { cwd, head, git }: ReturnType<typeof makeRepo>,
) {
  const remote = name === "redirect" ? "upstream" : "origin";
  if (name === "redirect") {
    git("remote", "add", remote, "https://github.com/other/widget.git");
    writeFileSync(join(cwd, "AGENTS.md"), "## Orchestration\n- Prod-remote: upstream\n");
    git("commit", "-am", "anchor");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
  }
  if (name === "alternate") mkdirSync(join(cwd, ".agents"));
  const file = name === "alternate" ? ".agents/orchestration.md" : "AGENTS.md";
  const redirect = name === "redirect" ? "- Prod-remote: upstream\n" : "";
  writeFileSync(
    join(cwd, file),
    "## Orchestration\n" +
      redirect +
      declaration +
      '\n- Review-options: {"post_cap_fix_review":"never"}\n',
  );
  git("add", ".");
  git("commit", "-m", "target");
  git("update-ref", "refs/remotes/" + remote + "/main", "HEAD");
  git("symbolic-ref", "refs/remotes/" + remote + "/HEAD", "refs/remotes/" + remote + "/main");
  git("reset", "--hard", head);
  if (name !== "contained") git("commit", "--allow-empty", "-m", "checkout");
}

for (const [name, declaration] of Object.entries(cases)) {
  void test("target compatibility: " + name, async (t) => {
    pinUuid(t);
    const { env, assets, pyLedger, tsLedger } = makeBox();
    const repo = makeRepo();
    const { cwd } = repo;
    const args = [
      "--ref",
      name === "redirect" ? "item-7" : ref,
      "--repo-dir",
      cwd,
      "--assets",
      assets,
      "--now",
      NOW,
      "--ledger",
    ];
    const first = runPython(cwd, [...args, pyLedger, "--run-id", "r1"], env);
    assert.equal(first.rc, 0, first.stdout);
    const prior = readFileSync(pyLedger);
    target(name, declaration, repo);
    for (const mode of [
      ["--run-id", "r1"],
      ["--run-id", "r2"],
      ["--cap"],
      ["--cap", "--close-and-redesign"],
    ]) {
      await t.test(mode.join(" "), () => {
        const seed = mode.includes("r1") ? Buffer.alloc(0) : prior;
        writeFileSync(pyLedger, seed);
        writeFileSync(tsLedger, seed);
        const py = runPython(cwd, [...args, pyLedger, ...mode], env);
        const argv = [...args, tsLedger, ...mode];
        if (name === "healthy") {
          const result = runReviewRoundCommand(argv, { cwd, env });
          assert.equal(result.status, "handled", JSON.stringify(result));
          assert.equal(result.exitCode, py.rc);
          assert.equal(result.stdout, py.stdout.replaceAll(pyLedger, tsLedger));
          assert.deepEqual(readFileSync(tsLedger), readFileSync(pyLedger));
          return;
        }
        if (!["invalid", "repeated", "options"].includes(name)) {
          assert.equal(py.rc, 3, py.stdout);
          assert.ok(py.stdout.includes("Skill-version"), py.stdout);
          assert.deepEqual(readFileSync(pyLedger), seed);
        }
        const cli = spawnSync(
          process.execPath,
          [
            "--input-type=module",
            "--eval",
            `import { runNodePorted } from ${JSON.stringify(wire.href)};
process.exitCode = (await runNodePorted(${JSON.stringify(["review-round", ...argv])}, { follow: new Map() })) ?? 97;`,
          ],
          { cwd, env: { ...env, AO_ENGINE: "ts" }, encoding: "utf8" },
        );
        assert.deepEqual([cli.status, cli.stdout, cli.stderr], [97, "", ""]);
        assert.deepEqual(readFileSync(tsLedger), seed);
      });
    }
  });
}
