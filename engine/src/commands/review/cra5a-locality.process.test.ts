import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { makeBox, makeRepo, NOW, runPython } from "./cra5a-fixtures.process.test.ts";
import { runReviewRoundCommand } from "./review-round-cli.ts";

const upstream = "https://github.com/acme/widget.git";
function scenario(kind: "fork" | "rename") {
  const fork = kind === "fork";
  const prior = fork ? "github.com/user/widget" : "github.com/acme/other";
  const { cwd, git } = makeRepo({ remote: "https://" + prior + ".git" });
  const commitName = (name: string) => {
    writeFileSync(join(cwd, "AGENTS.md"), "## Orchestration\n- Repo-name: " + name + "\n");
    git("add", "AGENTS.md");
    git("commit", "-m", "Name project " + name);
  };
  if (fork) git("remote", "add", "upstream", upstream);
  else {
    git("switch", "--orphan", "before-rename");
    commitName("other");
  }
  const { env, assets, tsLedger, gitCalls } = makeBox();
  const flags = ["--now", NOW, "--assets", assets, "--ledger", tsLedger];
  const seed = runPython(
    cwd,
    [
      "--ref",
      prior + "#1",
      "--self",
      "--run-id",
      "p1",
      ...(fork ? ["--repo-name", "fork"] : []),
      ...flags,
    ],
    env,
  );
  assert.equal(seed.rc, 0, seed.stdout);
  const before = readFileSync(tsLedger);
  const rows = before
    .toString("utf8")
    .trim()
    .split("\n")
    .map(
      (line) =>
        JSON.parse(line) as {
          event: string;
          repo: string;
          ref: string;
          ref_identity?: { proof?: { fetch?: string } };
        },
    );
  const review = rows.find((row) => row.event === "self-review");
  assert.equal(review?.repo, fork ? "fork" : "other");
  assert.equal(review.ref, prior + "#1");
  assert.equal(review.ref_identity?.proof?.fetch, prior);
  if (!fork) {
    commitName("widget");
    git("remote", "set-url", "origin", upstream);
  }
  return { cwd, env, flags, before, tsLedger, gitCalls };
}

for (const kind of ["fork", "rename"] as const) {
  for (const [spelling, ref] of [
    ["short", "github.com/acme/widget#1"],
    ["URL", "https://github.com/acme/widget/pull/1"],
  ] as const) {
    for (const mode of ["--self", "--cap"]) {
      void test(
        "#2174 " + kind + " " + spelling + " " + mode + " requires canonical project admission",
        () => {
          const { cwd, env, flags, before, tsLedger, gitCalls } = scenario(kind);
          const args = [
            "--ref",
            ref,
            mode,
            ...(mode === "--self" ? ["--run-id", "s1"] : []),
            "--repo-dir",
            cwd,
            ...flags,
          ];
          const oracle = runPython(cwd, args, env);
          assert.equal(oracle.rc, 3, oracle.stdout);
          const lines = oracle.stdout.split("\n");
          assert.ok(lines.includes("verified projects: widget"), oracle.stdout);
          assert.ok(
            lines.some((line) =>
              line.startsWith("action: hold review; name the canonical project"),
            ),
            oracle.stdout,
          );
          assert.deepEqual(readFileSync(tsLedger), before);
          const calls = gitCalls().length;
          const result = runReviewRoundCommand(args, { cwd, env });
          assert.deepEqual(result, {
            status: "defer",
            reason: spelling === "URL" ? "--ref URL needs argparse" : "mixed review ref spellings",
          });
          const after = readFileSync(tsLedger);
          assert.deepEqual(
            {
              status: result.status,
              addedBytes: after.length - before.length,
              gitSpawns: gitCalls().length - calls,
            },
            { status: "defer", addedBytes: 0, gitSpawns: 0 },
            JSON.stringify(result),
          );
          assert.deepEqual(after, before);
        },
      );
    }
  }
}
