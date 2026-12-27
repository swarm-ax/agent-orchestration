import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { fixture } from "./fixture.test.ts";

const args = ["--retire", "--adapter", "github"];
void test("F1: Python recognizes dotted and dotless i policy headings", () =>
  fixture(({ cli, env, repo, add, effects, native }) => {
    add("topic");
    const before = effects();
    for (const letter of ["ı", "İ"]) {
      writeFileSync(
        join(repo, "AGENTS.md"),
        "## Orchestrat" + letter + 'on\n- Worktrees: {"retire":"off"}\n',
      );
      assert.ok(
        execFileSync("python3", [cli, "worktrees", ...args], {
          cwd: repo,
          env,
          encoding: "utf8",
        }).includes("retirement disabled"),
      );
      assert.deepEqual(native(args), { status: "defer", reason: "worktrees policy needs Python" });
      assert.deepEqual(effects(), before);
    }
  }));

void test("F2: CR in linked Git metadata makes Python keep and the engine defer", () =>
  fixture(({ dir, git, add, cli, env, repo, native, effects }) => {
    add("topic");
    const tree = join(dir, "a !ñ");
    const admin = git("-C", tree, "rev-parse", "--absolute-git-dir");
    renameSync(admin, admin + "\rdata");
    writeFileSync(join(tree, ".git"), "gitdir: " + admin + "\rdata\n");
    const before = effects();
    assert.ok(
      execFileSync("python3", [cli, "worktrees", ...args], {
        cwd: repo,
        env,
        encoding: "utf8",
      }).includes("unreadable"),
    );
    assert.ok(effects().exists);
    assert.deepEqual(native(args), { status: "defer", reason: "worktrees encoding needs Python" });
    assert.deepEqual(effects(), before);
  }));

function hook(dir: string, script: string) {
  const gh = join(dir, "gh");
  writeFileSync(
    gh,
    readFileSync(gh, "utf8").replace('if [ "$1" = repo ]', script + '\nif [ "$1" = repo ]'),
  );
}
void test("F2: separate Git directory with CR defers before PR queries and summary", () =>
  fixture(({ dir, git, add, native, effects }) => {
    git("init", "--separate-git-dir", join(dir, "admin\rdata"));
    add("topic");
    const before = effects();
    assert.deepEqual(native(args), { status: "defer", reason: "worktrees encoding needs Python" });
    assert.deepEqual(effects(), before);
  }));

const binary = process.env.AO_WORKTREES_BINARY;
for (const [change, command, reason] of [
  ["nested checkout", 'mkdir -p "$HOME/a !ñ/ignored/.git"', "nested"],
  [
    "new SHA",
    'git -C "$HOME/a !ñ" -c user.name=Test -c user.email=test@example.invalid commit -q --allow-empty -m later',
    "unpushed",
  ],
  ["branch switch", 'git -C "$HOME/a !ñ" branch -m other', "unreadable"],
] as const) {
  for (const mode of binary === undefined ? ["node"] : ["node", "binary"]) {
    void test("F3: " + change + " during final PR lookup prevents removal in " + mode, () =>
      fixture(({ repo, dir, tree, add, native, effects, env }) => {
        writeFileSync(join(repo, ".git/info/exclude"), "ignored/\n");
        add("topic");
        hook(dir, 'if [ "$(wc -l < "$HOME/calls")" = 4 ]; then ' + command + " || exit 1; fi");
        if (mode === "binary" && binary !== undefined) {
          const stub = join(dir, "stub.py");
          writeFileSync(stub, "import sys; sys.exit(97)\n");
          const stdout = execFileSync(binary, ["worktrees", ...args], {
            cwd: repo,
            env: { ...env, AO_ENGINE: "ts", AO_PYTHON_CLI: stub },
            encoding: "utf8",
            timeout: 15000,
          });
          assert.ok(stdout.includes("keep a%20%21%C3%B1 " + reason), stdout);
        } else {
          const result = native(args);
          assert.ok(
            result.status === "handled" && result.stdout.includes("keep a%20%21%C3%B1 " + reason),
            JSON.stringify(result),
          );
        }
        assert.ok(existsSync(tree));
        if (reason === "nested") assert.ok(existsSync(join(tree, "ignored/.git")));
        assert.equal(effects().trace.trim().split("\n").length, 4);
      }),
    );
  }
}

void test("F4: summary follows assets symlink retargeted during a PR lookup", () =>
  fixture(({ repo, dir, assets, add, compare, effects }) => {
    add("topic");
    const next = join(dir, "next");
    mkdirSync(next);
    renameSync(assets, join(dir, "old"));
    writeFileSync(join(next, "assets"), "");
    hook(dir, 'ln -sfn "$HOME/next/assets" "$HOME/assets.yaml"');
    compare(
      ["--adapter", "github"],
      repo,
      () => {
        rmSync(assets, { force: true });
        symlinkSync(join(dir, "old"), assets);
      },
      next,
    );
    assert.equal(effects().file, undefined);
  }));

for (const key of ["GH_REPO", "GH_HOST"]) {
  void test("F5: " + key + " defers before GitHub or removal", () =>
    fixture(({ repo, git, add, native, effects }) => {
      git("remote", "add", "origin", "https://example.invalid/local/repo.git");
      add("topic");
      const before = effects();
      assert.deepEqual(native(args, repo, { [key]: key === "GH_REPO" ? "O/R" : "other.invalid" }), {
        status: "defer",
        reason: "worktrees GitHub override needs Python",
      });
      assert.deepEqual(effects(), before);
    }),
  );
}
