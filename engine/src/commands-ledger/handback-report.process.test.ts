import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { runLedgerMutation } from "../commands/ledger/entry.ts";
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
  const paths = { cwd: work, assetsPath: env.AGENT_ORCHESTRATION_ASSETS, env };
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

await test("a byte-order mark is stripped before the status line", () => {
  compare(`\uFEFFSTATUS: DONE\nPR ${URL_A}, head 0123abc\n`, ["--expect-pr"]);
  compare("\uFEFF\nSTATUS: ESCALATE\n", []);
});

// `url.*.insteadOf` set in only one of the two environments: the caller's alone decides which
// repository `origin` names, and so whether the pull request is this checkout's.
const REWRITE = {
  GIT_CONFIG_COUNT: "1",
  GIT_CONFIG_KEY_0: "url.git@github.com:o/proj.insteadOf",
  GIT_CONFIG_VALUE_0: "alias:proj",
};
for (const [name, caller, outer, status] of [
  ["only the caller rewrites", REWRITE, {}, "done"],
  ["only the process rewrites", {}, REWRITE, "incomplete"],
] as const) {
  await test(`expected repository when ${name}`, () => {
    const box = sandbox(`STATUS: DONE\nPR ${URL_A}, head 0123abc\n`);
    const saved = { ...process.env };
    try {
      spawnSync("git", ["remote", "set-url", "origin", "alias:proj"], {
        cwd: box.work,
        env: box.env,
      });
      Object.assign(process.env, outer);
      const env = { ...box.env, ...caller };
      const args = ["--ref", "task-1", "--report", "r.md", "--expect-pr"];
      const inputs = { ...box.paths, env, skillVersion: "0.0.0" };
      const actual = runLedgerMutation("handback", args, inputs);
      const expected = spawnSync("python3", ["-I", orch, "handback", ...args], {
        cwd: box.work,
        env,
        encoding: "utf8",
      });
      assert.equal(actual.status, "handled", JSON.stringify(actual));
      assert.deepEqual(
        [actual.exitCode, actual.stdout, actual.stderr],
        [expected.status, expected.stdout, expected.stderr],
      );
      assert.ok(actual.stdout.includes(`handback: ${status} |`), actual.stdout);
    } finally {
      for (const key of Object.keys(outer)) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
      rmSync(box.dir, { recursive: true, force: true });
    }
  });
}

await test("Git runs from the checkout root, relative Git selectors defer", () => {
  const box = sandbox("");
  try {
    const sub = join(box.work, "sub");
    mkdirSync(sub);
    writeFileSync(join(sub, "r.md"), `STATUS: DONE\nPR ${URL_A}, head 0123abc\n`);
    spawnSync("git", ["remote", "set-url", "origin", "alias:proj"], {
      cwd: box.work,
      env: box.env,
    });
    writeFileSync(
      join(box.work, "global"),
      '[url "git@github.com:o/proj"]\n\tinsteadOf = alias:proj\n',
    );
    const args = ["--ref", "task-1", "--report", "r.md", "--expect-pr"];
    const run = (extra: Record<string, string>) => {
      const env = { ...box.env, ...extra };
      const inputs = { ...box.paths, cwd: sub, env, skillVersion: "0.0.0" };
      const actual = runLedgerMutation("handback", args, inputs);
      const options = { cwd: sub, env, encoding: "utf8" } as const;
      return { actual, expected: spawnSync("python3", ["-I", orch, "handback", ...args], options) };
    };
    // Relative to the root this file exists; relative to `sub` it does not.
    const { actual, expected } = run({ GIT_CONFIG_GLOBAL: "global" });
    assert.equal(actual.status, "handled", JSON.stringify(actual));
    assert.equal(actual.stdout, expected.stdout);
    assert.ok(actual.stdout.includes("handback: done |"), actual.stdout);
    spawnSync("git", ["remote", "set-url", "origin", "git@github.com:o/proj.git"], {
      cwd: box.work,
      env: box.env,
    });
    const relative = run({ GIT_DIR: "../.git", GIT_WORK_TREE: ".." });
    assert.equal(relative.actual.status, "defer", JSON.stringify(relative.actual));
    assert.ok(relative.expected.stdout.includes("handback: incomplete |"));
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

await test("a path with .. is Python's to open", () => {
  const box = sandbox("STATUS: DONE\n");
  try {
    mkdirSync(join(box.dir, "other", "child"), { recursive: true });
    writeFileSync(join(box.dir, "other", "r.md"), "STATUS: ESCALATE\n");
    writeFileSync(join(box.dir, "other", "only.md"), "STATUS: ESCALATE\n");
    symlinkSync("../other/child", join(box.work, "linked"));
    const run = (report: string, ...flags: string[]) => {
      const args = ["--ref", "task-1", "--report", report, ...flags];
      const options = { cwd: box.work, env: box.env, encoding: "utf8" } as const;
      return {
        actual: runLedgerCommand("handback", args, box.paths),
        expected: spawnSync("python3", ["-I", orch, "handback", ...args], options),
      };
    };
    for (const [report, code, output] of [
      ["linked/../r.md", 0, "declared status: escalate"],
      ["linked/../only.md", 0, "declared status: escalate"],
      ["missing/../r.md", 1, "a readable report"],
    ] as const) {
      const { actual, expected } = run(report);
      assert.equal(actual.status, "defer", JSON.stringify(actual));
      assert.equal(expected.status, code);
      assert.ok(expected.stdout.includes(output), expected.stdout);
    }
    // Lexically absent, but Python finds this sidecar through the link.
    const sidecar = run("r.md", "--receipt", "linked/../only.md");
    assert.equal(sidecar.actual.status, "defer", JSON.stringify(sidecar.actual));
    assert.ok(!sidecar.expected.stdout.includes("supply a readable JSON file"));
    // Python drops a trailing slash and `.`, as the port does.
    for (const report of ["r.md/", "./r.md"]) {
      const { actual, expected } = run(report);
      assert.equal(actual.status, "handled", JSON.stringify(actual));
      assert.equal(actual.stdout, expected.stdout);
    }
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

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
