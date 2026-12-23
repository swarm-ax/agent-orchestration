import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { runLedgerCommand } from "./entry.ts";

// Differential parity for `handback --report`: each handled case must print what the real orch.py
// prints for the same files, and write nothing.
const root = new URL("../../../", import.meta.url).pathname;
const orch = join(root, "skills/agent-orchestration/scripts/orch.py");
const URL_A = "https://github.com/o/proj/pull/3";
const OTHER = "https://github.com/other/thing/pull/9";

const bodies: Record<string, string> = {
  empty: "",
  delivery: `PR ${URL_A}, head 0123abc, checks green\n`,
  "other repo and its head": `PR ${URL_A}, head 0123abc\nPR ${OTHER}, head 1234567\nhead: ABCDEF12\n`,
  "head glued to a url": `${URL_A}head 0123abc\nsubhead 1111111 head 2222222\n`,
  "quoted url": 'PR https://github.com/o/pr"oj/pull/3, head 0123abc\n',
};
const flagSets = [[], ["--expect-pr"], ["--design-block"], ["--expect-pr", "--run-id", "R1"]];

function sandbox(report: string | Buffer) {
  const dir = mkdtempSync(join(tmpdir(), "handback-report-"));
  const home = join(dir, "home");
  const work = join(dir, "work");
  mkdirSync(home);
  mkdirSync(work);
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    AGENT_ORCHESTRATION_ASSETS: join(home, "assets.yaml"),
    LANG: "C.UTF-8",
    PYTHONDONTWRITEBYTECODE: "1",
  };
  for (const args of [
    ["init", "-q"],
    ["remote", "add", "origin", "git@github.com:o/proj.git"],
  ])
    spawnSync("git", args, { cwd: work, env });
  writeFileSync(join(work, "r.md"), report);
  const paths = { cwd: work, assetsPath: env.AGENT_ORCHESTRATION_ASSETS };
  return { dir, home, work, env, paths };
}

function compare(report: string, flags: string[]): void {
  const box = sandbox(report);
  try {
    const args = ["--ref", "task-1", "--report", "r.md", ...flags];
    const actual = runLedgerCommand("handback", args, box.paths);
    const expected = spawnSync("python3", ["-I", orch, "handback", ...args], {
      cwd: box.work,
      env: box.env,
      encoding: "utf8",
    });
    assert.equal(actual.status, "handled", JSON.stringify(actual));
    assert.deepEqual(
      [actual.exitCode, actual.stdout, actual.stderr],
      [expected.status, expected.stdout, expected.stderr],
    );
    assert.deepEqual(readdirSync(box.home), []);
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
}

for (const [name, body] of Object.entries(bodies)) {
  for (const status of ["STATUS: DONE", "STATUS: ESCALATE"]) {
    await test(`${status}: ${name}`, () => {
      for (const flags of flagSets) compare(`\n${status}\n${body}`, flags);
    });
  }
}

await test("a missing receipt sidecar is refused like Python", () => {
  compare("STATUS: DONE\n", ["--receipt", "none.json"]);
});

const deferred: Array<[string, string | Buffer, string[]]> = [
  ["no status line", "text\n", []],
  ["blocked", "STATUS: BLOCKED\n", []],
  ["incomplete", "STATUS: INCOMPLETE\n", []],
  ["receipt block", "STATUS: DONE\n```orch-receipt\n{}\n```\n", []],
  ["present sidecar", "STATUS: DONE\n", ["--receipt", "r.md"]],
  ["not UTF-8", Buffer.from([0x53, 0xff]), []],
  ["huge", `STATUS: DONE\n${"x".repeat(300_000)}`, []],
  ["run id to validate", "STATUS: DONE\n", ["--run-id", "a b"]],
  ["non-ASCII url", "STATUS: DONE\nhttps://github.com/ñ/proj/pull/3\n", []],
];
for (const [name, report, flags] of deferred) {
  await test(`defers: ${name}`, () => {
    const box = sandbox(report);
    try {
      const args = ["--ref", "task-1", "--report", "r.md", ...flags];
      assert.equal(runLedgerCommand("handback", args, box.paths).status, "defer");
    } finally {
      rmSync(box.dir, { recursive: true, force: true });
    }
  });
}
