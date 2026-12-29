// Which files of the working directory refuse an escalation when they change under the ledger lock,
// as `revision` (orch_identity_admission.py) lists them.
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { watchEffect } from "./escalate-effect.ts";

type Layout = { name: string; files: Record<string, string>; watched: string[]; other: string[] };

const policy = ["work/AGENTS.md", "work/.agents/orchestration.md"];
const layouts: Layout[] = [
  {
    name: "a checkout",
    files: {
      "work/.git/HEAD": "ref: refs/heads/main\n",
      "work/.git/refs/remotes/origin/HEAD": "ref: refs/remotes/origin/main\n",
    },
    watched: [
      ...policy,
      "work/.git/HEAD",
      "work/.git/config",
      "work/.git/config.worktree",
      "work/.git/packed-refs",
      "work/.git/refs/heads/main",
      "work/.git/refs/remotes/origin/HEAD",
      "work/.git/refs/remotes/origin/main",
    ],
    other: ["work/README.md", "AGENTS.md", "work/.git/index", "work/.git/refs/heads/other"],
  },
  ...["../repo/.git/worktrees/work", "/repo/.git/worktrees/work"].map((gitDir): Layout => ({
    name: `a linked checkout at ${gitDir}`,
    files: {
      "work/.git": `gitdir: ${gitDir}\n`,
      "repo/.git/worktrees/work/HEAD": "ref: refs/heads/topic\n",
      "repo/.git/worktrees/work/commondir": "../..\n",
    },
    watched: [
      ...policy,
      "work/.git",
      "repo/.git/worktrees/work/HEAD",
      "repo/.git/worktrees/work/commondir",
      "repo/.git/worktrees/work/config.worktree",
      "repo/.git/config",
      "repo/.git/packed-refs",
      "repo/.git/refs/heads/topic",
    ],
    other: ["repo/.git/HEAD", "repo/.git/refs/heads/main"],
  })),
  {
    name: "a HEAD that leaves the refs",
    files: { "work/.git/HEAD": "ref: refs/../config.other\n" },
    watched: ["work/.git/HEAD"],
    other: ["work/.git/config.other"],
  },
  {
    name: "a file where the policy folder goes",
    files: { "work/.agents": "x" },
    watched: ["work/AGENTS.md"],
    other: ["work/.agents"],
  },
  { name: "a plain directory", files: {}, watched: [...policy, "work/.git"], other: ["work/x"] },
];

for (const { name, files, watched, other } of layouts)
  for (const [path, moves] of [
    ...watched.map((file) => [file, true] as const),
    ...other.map((file) => [file, false] as const),
  ])
    void test(`${name}: ${path} ${moves ? "refuses" : "does not refuse"} the write`, (t) => {
      const dir = mkdtempSync(join(tmpdir(), "escalate-effect-"));
      t.after(() => rmSync(dir, { recursive: true, force: true }));
      const write = (file: string, text: string) => {
        mkdirSync(dirname(join(dir, file)), { recursive: true });
        appendFileSync(join(dir, file), text);
      };
      mkdirSync(join(dir, "work"));
      for (const [file, text] of Object.entries(files))
        write(file, text.replace("gitdir: /", `gitdir: ${dir}/`));
      const input = join(dir, "ledger.jsonl");
      const effect = watchEffect(join(dir, "work"), [input]);
      assert.equal(effect.checkoutMoved(), false);
      write(path, "gitdir: elsewhere\n");
      assert.equal(effect.checkoutMoved(), moves);
      assert.equal(effect.inputsMoved(), false);
      writeFileSync(input, "{}\n");
      assert.equal(effect.inputsMoved(), true);
    });
