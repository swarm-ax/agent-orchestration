import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";

import { cleanRef } from "../projection/clean-ref.ts";
import { runDispatchCheck } from "./entry.ts";
import { checkContextChoices, contextMismatch } from "./expected-context.ts";
import { guarded, readArgs } from "./result.ts";

const root = new URL("../../../", import.meta.url).pathname;
const orch = join(root, "skills/agent-orchestration/scripts/orch.py");
const NOW = "2026-03-02T12:00:00+00:00";
const ref = "github.com/o/r#12";
const rung = "claude:claude-opus-5-5@high";
const identity = {
  version: 1,
  authority: "github.com",
  repo_path: "o/r",
  kind: "pr",
  item_id: "12",
  proof: { fetch: "github.com/o/r" },
};
const assets = `version: 1
preferences:
  pay_per_use: never
providers:
  - id: claude
    models: [claude-opus-5-5]
`;

type Fields = Record<string, unknown>;

const receipt = (over: Fields = {}): Fields => ({
  event: "select-receipt",
  ts: "2026-03-02T11:00:00+00:00",
  repo: "r",
  ref: cleanRef(ref),
  run_id: "sel-1",
  role: "reviewer",
  complexity: "standard",
  risk: "low",
  rubric: null,
  rung,
  service_tier: "default",
  candidates: [rung],
  provider_instance: "claude",
  score_breakdown: { [rung]: { capability: 2.0, measured_cost: [1, 2.5] } },
  provisional: false,
  ref_identity: identity,
  ...over,
});

const lines = (...rows: Fields[]): string => rows.map((row) => JSON.stringify(row) + "\n").join("");

function tree(dir: string): [string, string][] {
  return readdirSync(dir, { recursive: true })
    .map(String)
    .filter((name) => !name.split("/").includes(".git"))
    .sort()
    .map((name) => {
      const path = join(dir, name);
      const isFile = statSync(path, { throwIfNoEntry: false })?.isFile() === true;
      return [name, isFile ? readFileSync(path, "latin1") : "/"];
    });
}

function makeSandbox(options: {
  homeFiles?: Record<string, string> | undefined;
  workFiles?: Record<string, string> | undefined;
  repoDir?: boolean | undefined;
  gitInWork?: boolean | undefined;
}) {
  const base = realpathSync(mkdtempSync("/tmp/dispatch-j2e-"));
  const home = join(base, "home");
  const work = join(base, "work");
  const repo = join(base, "repo");
  mkdirSync(home, { recursive: true });
  mkdirSync(work, { recursive: true });
  for (const [name, text] of Object.entries({ "assets.yaml": assets, ...options.homeFiles })) {
    mkdirSync(dirname(join(home, name)), { recursive: true });
    writeFileSync(join(home, name), text);
  }
  for (const [name, text] of Object.entries(options.workFiles ?? {})) {
    mkdirSync(dirname(join(work, name)), { recursive: true });
    writeFileSync(join(work, name), text);
  }
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    AGENT_ORCHESTRATION_ASSETS: join(home, "assets.yaml"),
    LANG: "C.UTF-8",
    PYTHONDONTWRITEBYTECODE: "1",
    _AO_HANDED_OFF: "1",
  };
  const initRepo = (dir: string) => {
    mkdirSync(dir, { recursive: true });
    assert.equal(spawnSync("git", ["init", "-q", dir], { env }).status, 0);
    assert.equal(
      spawnSync("git", ["-C", dir, "remote", "add", "origin", "https://github.com/o/r.git"], {
        env,
      }).status,
      0,
    );
    writeFileSync(join(dir, "AGENTS.md"), "## Orchestration\n\n- Repo-name: r\n");
  };
  if (options.gitInWork ?? true) initRepo(work);
  if (options.repoDir === true) initRepo(repo);

  const runPy = (args: string[]) =>
    spawnSync("python3", [orch, "dispatch-check", ...args], {
      cwd: work,
      encoding: "utf8",
      input: "",
      timeout: 60_000,
      env,
    });
  const runTs = (args: string[]) =>
    runDispatchCheck(args, {
      cwd: work,
      repoRoot: work,
      assetsPath: join(home, "assets.yaml"),
      env,
    });

  return {
    base,
    home,
    work,
    repo,
    env,
    runPy,
    runTs,
    cleanup: () => rmSync(base, { recursive: true, force: true }),
  };
}

const baseArgs = (extra: string[] = []): string[] => [
  "--ref",
  ref,
  "--selection",
  "sel-1",
  "--now",
  NOW,
  "--worker-run",
  "run-1",
  "--provider",
  "claude",
  "--model",
  "claude-opus-5-5",
  "--effort",
  "high",
  "--service-tier",
  "default",
  ...extra,
];

// --- Unit tests for expected-context.ts ---

void test("expected-context: matching role/complexity/risk returns undefined", () => {
  const args = readArgs(
    ["--role", "reviewer", "--complexity", "standard", "--risk", "low"],
    ["--role", "--complexity", "--risk"],
    [],
  );
  checkContextChoices(args);
  assert.equal(
    contextMismatch(args, { role: "reviewer", complexity: "standard", risk: "low" }),
    undefined,
  );
});

void test("expected-context: differing complexity returns Python refusal text", () => {
  const args = readArgs(
    ["--role", "reviewer", "--complexity", "hard", "--risk", "low"],
    ["--role", "--complexity", "--risk"],
    [],
  );
  assert.equal(
    contextMismatch(args, { role: "reviewer", complexity: "standard", risk: "low" }),
    "match --complexity 'hard' to the receipt complexity 'standard' or omit --complexity",
  );
});

void test("expected-context: invalid choice defers with argparse choice", () => {
  const args = readArgs(["--complexity", "bogus"], ["--complexity", "--risk"], []);
  const res = guarded(() => {
    checkContextChoices(args);
    return { status: "handled", exitCode: 0, stdout: "", stderr: "" };
  });
  assert.equal(res.status, "defer");
  assert.equal(res.reason, "argparse choice");
});

// --- Form 1: --complexity and --risk (with --role) on --selection ---

void test("J2e form 1: equal --role/--complexity/--risk matches Python natively", () => {
  const pyBox = makeSandbox({ homeFiles: { "ledger.jsonl": lines(receipt()) } });
  const tsBox = makeSandbox({ homeFiles: { "ledger.jsonl": lines(receipt()) } });
  try {
    const args = baseArgs(["--role", "reviewer", "--complexity", "standard", "--risk", "low"]);
    const py = pyBox.runPy(args);
    const ts = tsBox.runTs(args);
    assert.equal(ts.status, "handled");
    assert.equal(ts.exitCode, py.status);
    assert.equal(ts.stdout, py.stdout);
    assert.equal(ts.stderr, py.stderr);
  } finally {
    pyBox.cleanup();
    tsBox.cleanup();
  }
});

void test("J2e form 1: differing --complexity refuses identically with 0 writes", () => {
  const pyBox = makeSandbox({ homeFiles: { "ledger.jsonl": lines(receipt()) } });
  const tsBox = makeSandbox({ homeFiles: { "ledger.jsonl": lines(receipt()) } });
  try {
    const before = tree(tsBox.base);
    const args = baseArgs(["--role", "reviewer", "--complexity", "hard", "--risk", "low"]);
    const py = pyBox.runPy(args);
    const ts = tsBox.runTs(args);
    assert.equal(ts.status, "handled");
    assert.equal(ts.exitCode, py.status);
    assert.equal(ts.stdout, py.stdout);
    assert.equal(ts.stderr, py.stderr);
    assert.deepEqual(tree(tsBox.base), before);
  } finally {
    pyBox.cleanup();
    tsBox.cleanup();
  }
});

void test("J2e form 1: differing --risk refuses identically with 0 writes", () => {
  const pyBox = makeSandbox({ homeFiles: { "ledger.jsonl": lines(receipt()) } });
  const tsBox = makeSandbox({ homeFiles: { "ledger.jsonl": lines(receipt()) } });
  try {
    const before = tree(tsBox.base);
    const args = baseArgs(["--role", "reviewer", "--complexity", "standard", "--risk", "high"]);
    const py = pyBox.runPy(args);
    const ts = tsBox.runTs(args);
    assert.equal(ts.status, "handled");
    assert.equal(ts.exitCode, py.status);
    assert.equal(ts.stdout, py.stdout);
    assert.equal(ts.stderr, py.stderr);
    assert.deepEqual(tree(tsBox.base), before);
  } finally {
    pyBox.cleanup();
    tsBox.cleanup();
  }
});

void test("J2e form 1: differing --role refuses identically with 0 writes", () => {
  const pyBox = makeSandbox({ homeFiles: { "ledger.jsonl": lines(receipt()) } });
  const tsBox = makeSandbox({ homeFiles: { "ledger.jsonl": lines(receipt()) } });
  try {
    const before = tree(tsBox.base);
    const args = baseArgs(["--role", "implementer", "--complexity", "standard", "--risk", "low"]);
    const py = pyBox.runPy(args);
    const ts = tsBox.runTs(args);
    assert.equal(ts.status, "handled");
    assert.equal(ts.exitCode, py.status);
    assert.equal(ts.stdout, py.stdout);
    assert.equal(ts.stderr, py.stderr);
    assert.deepEqual(tree(tsBox.base), before);
  } finally {
    pyBox.cleanup();
    tsBox.cleanup();
  }
});

void test("J2e form 1: invalid --complexity choice defers cleanly with 0 writes", () => {
  const tsBox = makeSandbox({ homeFiles: { "ledger.jsonl": lines(receipt()) } });
  try {
    const before = tree(tsBox.base);
    const ts = tsBox.runTs(baseArgs(["--complexity", "invalid"]));
    assert.equal(ts.status, "defer");
    assert.equal(ts.reason, "argparse choice");
    assert.deepEqual(tree(tsBox.base), before);
  } finally {
    tsBox.cleanup();
  }
});

void test("J2e form 1: missing receipt with --complexity/--risk refuses identically with 0 writes", () => {
  const pyBox = makeSandbox({ homeFiles: { "ledger.jsonl": "" } });
  const tsBox = makeSandbox({ homeFiles: { "ledger.jsonl": "" } });
  try {
    const before = tree(tsBox.base);
    const args = baseArgs(["--role", "reviewer", "--complexity", "standard", "--risk", "low"]);
    const py = pyBox.runPy(args);
    const ts = tsBox.runTs(args);
    assert.equal(ts.status, "handled");
    assert.equal(ts.exitCode, py.status);
    assert.equal(ts.stdout, py.stdout);
    assert.equal(ts.stderr, py.stderr);
    assert.deepEqual(tree(tsBox.base), before);
  } finally {
    pyBox.cleanup();
    tsBox.cleanup();
  }
});

// --- Form 2: --repo-dir without --final-review ---

void test("J2e form 2: --repo-dir without --final-review sets checkout natively", () => {
  const pyBox = makeSandbox({
    homeFiles: { "ledger.jsonl": lines(receipt()) },
    gitInWork: false,
    repoDir: true,
  });
  const tsBox = makeSandbox({
    homeFiles: { "ledger.jsonl": lines(receipt()) },
    gitInWork: false,
    repoDir: true,
  });
  try {
    const py = pyBox.runPy(baseArgs(["--repo-dir", pyBox.repo]));
    const ts = tsBox.runTs(baseArgs(["--repo-dir", tsBox.repo]));
    assert.equal(ts.status, "handled");
    assert.equal(ts.exitCode, py.status);
    assert.equal(ts.stdout, py.stdout);
    assert.equal(ts.stderr, py.stderr);
  } finally {
    pyBox.cleanup();
    tsBox.cleanup();
  }
});

for (const [name, ledger] of Object.entries({ ordinary: lines(receipt()), missing: "" })) {
  void test(`a range on the ${name} receipt gives Python's refusal before reading the observation`, () => {
    const path = "a worker's observation.json";
    const options = {
      workFiles: { [path]: "{", "custom ledger.jsonl": ledger },
    };
    const pyBox = makeSandbox(options);
    const tsBox = makeSandbox(options);
    try {
      const before = tree(tsBox.base);
      const args = [
        "--ref",
        ref,
        "--selection",
        "sel-1",
        "--now",
        NOW,
        "--worker-run",
        "run-1",
        "--repo-dir",
        ".",
        "--ledger",
        "custom ledger.jsonl",
        "--harness",
        "codex",
        "--observed",
        path,
        "--base",
        "a".repeat(40),
        "--head",
        "b".repeat(40),
      ];
      const py = pyBox.runPy(args);
      const ts = tsBox.runTs(args);
      assert.equal(py.status, 1, py.stderr);
      assert.deepEqual(ts, {
        status: "handled",
        exitCode: py.status,
        stdout: py.stdout,
        stderr: py.stderr,
      });
      assert.deepEqual(tree(tsBox.base), before);
      assert.deepEqual(tree(tsBox.base), tree(pyBox.base));
    } finally {
      pyBox.cleanup();
      tsBox.cleanup();
    }
  });
}

// --- Form 3: distinct static reason suffixes in observed.ts ---

void test("J2e form 3: observed.ts defer sites emit distinct static reason suffixes", () => {
  const cases: { name: string; args: string[]; work?: Record<string, string>; reason: string }[] = [
    {
      name: "invalid json",
      args: ["--ref", ref, "--selection", "sel-1", "--now", NOW, "--observed", "seen.json"],
      work: { "seen.json": "{" },
      reason: "observed settings need Python: invalid json",
    },
    {
      name: "root not object",
      args: ["--ref", ref, "--selection", "sel-1", "--now", NOW, "--observed", "seen.json"],
      work: { "seen.json": "[]" },
      reason: "observed settings need Python: root not object",
    },
    {
      name: "exclusive flags",
      args: [
        "--ref",
        ref,
        "--selection",
        "sel-1",
        "--now",
        NOW,
        "--observed",
        "seen.json",
        "--model",
        "claude-opus-5-5",
      ],
      work: { "seen.json": "{}" },
      reason: "observed settings need Python: exclusive flags",
    },
    {
      name: "raw transcript payload",
      args: [
        "--ref",
        ref,
        "--selection",
        "sel-1",
        "--now",
        NOW,
        "--harness",
        "codex",
        "--observed",
        "seen.json",
      ],
      work: { "seen.json": JSON.stringify({ type: "turn_context" }) },
      reason: "observed settings need Python: raw transcript payload",
    },
    {
      name: "missing required field",
      args: [
        "--ref",
        ref,
        "--selection",
        "sel-1",
        "--now",
        NOW,
        "--harness",
        "codex",
        "--worker-run",
        "run-1",
        "--observed",
        "seen.json",
      ],
      work: { "seen.json": JSON.stringify({ provider: "unknown" }) },
      reason: "observed settings need Python: missing required field",
    },
  ];
  for (const item of cases) {
    const box = makeSandbox({
      homeFiles: { "ledger.jsonl": lines(receipt()) },
      workFiles: item.work,
    });
    try {
      const before = tree(box.base);
      const res = box.runTs(item.args);
      assert.equal(res.status, "defer", item.name);
      assert.equal(res.reason, item.reason, item.name);
      assert.deepEqual(tree(box.base), before, item.name);
    } finally {
      box.cleanup();
    }
  }
});

// Python prints the cap advisory before it reads the context flags, so a refusal keeps it.
const differing: [string, string][] = [
  ["--role", "implementer"],
  ["--complexity", "hard"],
  ["--risk", "high"],
];
const shadow = { event: "review-round", ts: "2026-03-02T10:00:00+00:00", repo: "other" };
for (const [flag, value] of differing)
  for (const spelled of [undefined, "12", "pr-12", "#12"]) {
    const name = `J2e form 1: ${flag} refusal with ${spelled === undefined ? "no shadow" : `shadow ${spelled}`}`;
    void test(`${name} prints Python's whole output`, () => {
      const rows = spelled === undefined ? [] : [{ ...shadow, ref: spelled }];
      const ledger = lines(receipt(), ...rows);
      const pyBox = makeSandbox({ homeFiles: { "ledger.jsonl": ledger } });
      const tsBox = makeSandbox({ homeFiles: { "ledger.jsonl": ledger } });
      try {
        const before = tree(tsBox.base);
        const args = baseArgs([flag, value]);
        const py = pyBox.runPy(args);
        const ts = tsBox.runTs(args);
        assert.equal(py.stdout.startsWith("advisory: "), spelled !== undefined, py.stdout);
        assert.equal(ts.status, "handled");
        assert.equal(ts.exitCode, py.status);
        assert.equal(ts.stdout, py.stdout);
        assert.equal(ts.stderr, py.stderr);
        assert.deepEqual(tree(tsBox.base), before);
      } finally {
        pyBox.cleanup();
        tsBox.cleanup();
      }
    });
  }
