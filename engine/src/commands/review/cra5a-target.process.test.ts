import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { makeBox, makeRepo, NOW, runPython } from "./cra5a-fixtures.process.test.ts";
import { runReviewRoundCommand } from "./review-round-cli.ts";

const source = "git@github.com:acme/widget.git";
const field = "post_cap_fix_review";
const wire = new URL("../../slice-router/wire-node.ts", import.meta.url);
const shapes = [
  "missing",
  "fork",
  "foreign",
  "direct",
  "rewrite",
  "local",
  "advertised",
  "tracking",
  "state",
];

for (const shape of shapes) {
  for (const value of shape === "missing" ? ["Once", "once ", 1, true, null] : ["Once"]) {
    for (const mode of [["--run-id", "r9"], ["--cap"]]) {
      void test(`${mode[0]} without a usable remote HEAD: ${shape} ${JSON.stringify(value)}`, () => {
        const { cwd, git, head } = makeRepo({ remote: source, noRemoteHead: true });
        const { box, env, assets, tsLedger, pyLedger, gitCalls } = makeBox();
        const remote = shape === "fork" ? "upstream" : "origin";
        if (shape === "fork") {
          git("remote", "set-url", "origin", "git@github.com:fork/widget.git");
          git("remote", "add", remote, source);
          git("update-ref", "refs/remotes/origin/main", head);
          git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
        }
        if (shape === "rewrite") {
          git("config", "url.git@github.com:.insteadOf", "forge:");
          git("remote", "set-url", remote, "forge:acme/widget.git");
        }
        const file = join(cwd, "AGENTS.md");
        const project = readFileSync(file, "utf8");
        writeFileSync(
          file,
          project + "- Review-options: " + JSON.stringify({ [field]: value }) + "\n",
        );
        git("commit", "-am", "target");
        const bare = join(box, "target.git");
        git("clone", "--bare", cwd, bare);
        if (shape === "tracking") {
          // The advertised SHA is absent locally. Python reads the remote-tracking tip.
          const other = git("--git-dir", bare, "commit-tree", "HEAD^{tree}", "-m", "unfetched");
          git("--git-dir", bare, "update-ref", "refs/heads/main", other);
        }
        const prefix = "refs/remotes/" + remote + "/";
        git("update-ref", prefix + "main", shape === "advertised" ? head : "HEAD");
        writeFileSync(file, project);
        git("commit", "-am", "checkout");
        if (shape === "foreign") git("symbolic-ref", prefix + "HEAD", "refs/heads/main");
        if (shape === "direct") git("update-ref", prefix + "HEAD", "HEAD");
        const ssh = join(box, "ssh");
        writeFileSync(ssh, '#!/bin/sh\nexec git upload-pack "$TARGET"\n', { mode: 0o755 });
        const ref = shape === "local" ? "item-7" : "github.com/acme/widget#42";

        const state = join(box, "forge.json");
        if (shape === "state") {
          writeFileSync(
            state,
            JSON.stringify({
              target: ref,
              head: git("rev-parse", "HEAD"),
              base_ref: "main",
              base: git("rev-parse", prefix + "main"),
            }),
          );
        }
        const args = [
          ...(shape === "state" ? ["--forge-state", state] : []),
          "--ref",
          ref,
          ...mode,
          "--repo-dir",
          cwd,
          "--assets",
          assets,
          "--now",
          NOW,
          "--ledger",
        ];
        const py = runPython(cwd, [...args, pyLedger], {
          ...env,
          GIT_SSH_COMMAND: ssh,
          GIT_SSH_VARIANT: "ssh",
          TARGET: bare,
        });
        assert.equal(py.rc, 1, py.stdout);
        if (shape === "state" && mode[0] === "--cap")
          assert.ok(py.stdout.includes("action: run orch.py review-round --cap"));
        else assert.ok(py.stdout.includes("Review-options.post_cap_fix_review"));
        assert.equal(readFileSync(pyLedger, "utf8"), "");
        const before = gitCalls().length;
        const argv = [...args, tsLedger];
        const cli = spawnSync(
          process.execPath,
          [
            "--input-type=module",
            "--eval",
            `import { runNodePorted } from ${JSON.stringify(wire.href)};
process.exitCode = (await runNodePorted(${JSON.stringify(["review-round", ...argv])}, { follow: new Map() })) ?? 97;`,
          ],
          { cwd, env: { ...env, AO_ENGINE: "ts", GIT_ALLOW_PROTOCOL: "file" }, encoding: "utf8" },
        );
        assert.deepEqual([cli.status, cli.stdout, cli.stderr], [97, "", ""]);
        const result = runReviewRoundCommand(argv, { cwd, env });
        assert.equal(result.status, "defer");
        if (shape !== "state")
          assert.equal(result.reason, "target tip requires network or unported policy");
        assert.equal(readFileSync(tsLedger, "utf8"), "");
        assert.ok(
          !gitCalls()
            .slice(before)
            .some((line) => line.includes("ls-remote")),
        );
      });
    }
  }
}
