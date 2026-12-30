import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import type { Exec, ExecRequest } from "../../core/entry.ts";
import { tree } from "../../slice-router/host-shape/tree.ts";
import { runScopeCommand, type ScopeCommandResult } from "./scope-cli.ts";

const box = mkdtempSync(join(tmpdir(), "ao-scope-cli-unit-"));
after(() => rmSync(box, { recursive: true, force: true }));

function makeRepo(name: string, policy?: string): { dir: string; base: string; head: string } {
  const dir = join(box, name);
  mkdirSync(dir, { recursive: true });
  const env = {
    PATH: process.env.PATH ?? "",
    HOME: box,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.invalid",
    GIT_AUTHOR_DATE: "2026-12-01T00:00:00Z",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.invalid",
    GIT_COMMITTER_DATE: "2026-12-01T00:00:00Z",
  };
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: dir, env, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main", "--template=");
  writeFileSync(join(dir, "base.txt"), "hello\n");
  if (policy !== undefined) {
    mkdirSync(join(dir, ".agents"), { recursive: true });
    writeFileSync(join(dir, ".agents/orchestration.md"), policy);
  }
  git("add", "-A");
  git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src/app.ts"), "export const x = 1;\n");
  git("add", "-A");
  git("commit", "-qm", "change");
  const head = git("rev-parse", "HEAD");
  return { dir, base, head };
}

const cleanEnv = (): Record<string, string> => ({
  PATH: process.env.PATH ?? "",
  HOME: box,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
});

function expectDefer(argv: string[], cwd: string, reason: string): ScopeCommandResult {
  const frozen = Object.freeze([...argv]);
  const snap = [...frozen];
  const result = runScopeCommand(frozen, { cwd, env: cleanEnv(), home: box });
  assert.deepEqual(frozen, snap, "must not mutate argv");
  assert.deepEqual(result, { status: "defer", reason });
  return result;
}

void test("missing --base returns argparse usage exit 2", () => {
  const repo = makeRepo("missing-base");
  const result = runScopeCommand([], { cwd: repo.dir, env: cleanEnv(), home: box });
  assert.equal(result.status, "handled");
  assert.equal(result.exitCode, 2);
  assert.equal(result.stdout, "");
  assert.ok(result.stderr.includes("the following arguments are required: --base"), result.stderr);
});

void test("incomplete tasks return the action and unsupported flags defer without mutating argv", () => {
  const repo = makeRepo("incomplete");
  assert.deepEqual(
    runScopeCommand(["--base", repo.base, "--task", "confirmation"], {
      cwd: repo.dir,
      env: cleanEnv(),
    }),
    {
      status: "handled",
      exitCode: 1,
      stdout: "action: pass --role and --risk with --task\n",
      stderr: "",
    },
  );
  expectDefer(
    ["--base", repo.base, "--ledger", "ledger.jsonl"],
    repo.dir,
    "scope implementation receipt needs Python",
  );
  expectDefer(
    ["--base", repo.base, "--idempotency-key", "key-1"],
    repo.dir,
    "scope --idempotency-key needs Python",
  );
});

void test("criss-cross history uses the single base chosen by Git", () => {
  const repo = makeRepo("criss-cross");
  const env = {
    ...cleanEnv(),
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.invalid",
    GIT_AUTHOR_DATE: "2026-12-01T00:00:00Z",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.invalid",
    GIT_COMMITTER_DATE: "2026-12-01T00:00:00Z",
  };
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: repo.dir, env, encoding: "utf8" }).trim();
  git("switch", "-q", "-c", "side", repo.base);
  writeFileSync(join(repo.dir, "b.txt"), "b\n");
  git("add", "b.txt");
  git("commit", "-qm", "b");
  const b = git("rev-parse", "HEAD");
  git("switch", "-q", "main");
  writeFileSync(join(repo.dir, "a.txt"), "a\n");
  git("add", "a.txt");
  git("commit", "-qm", "a");
  const a = git("rev-parse", "HEAD");
  git("merge", "-q", "--no-edit", b);
  const x = git("rev-parse", "HEAD");
  git("switch", "-q", "side");
  git("merge", "-q", "--no-edit", a);
  const y = git("rev-parse", "HEAD");
  assert.equal(
    runScopeCommand(["--base", x, "--head", y], { cwd: repo.dir, env }).status,
    "handled",
  );
});

void test("compatibility warnings and unreadable policy silently defer; invalid Skill-version runs", () => {
  const unknown = makeRepo(
    "unknown-key",
    '# Orchestration policy\n\n- Board: {"unknown_option": 1}\n',
  );
  expectDefer(["--base", unknown.base], unknown.dir, "scope compatibility warning needs Python");

  const outdated = makeRepo(
    "outdated-skill",
    "# Orchestration policy\n\n- Skill-version: >=999.0.0\n",
  );
  expectDefer(["--base", outdated.base], outdated.dir, "scope compatibility warning needs Python");

  const unreadable = makeRepo("unreadable-policy");
  mkdirSync(join(unreadable.dir, ".agents"), { recursive: true });
  symlinkSync(join(box, "does-not-exist"), join(unreadable.dir, ".agents/orchestration.md"));
  expectDefer(
    ["--base", unreadable.base],
    unreadable.dir,
    "scope compatibility warning needs Python",
  );

  const invalid = makeRepo(
    "invalid-skill",
    "# Orchestration policy\n\n- Skill-version: bad-value\n",
  );
  const ok = runScopeCommand(["--base", invalid.base], {
    cwd: invalid.dir,
    env: cleanEnv(),
    home: box,
  });
  assert.deepEqual(ok, { status: "handled", exitCode: 0, stdout: "action: ok\n", stderr: "" });
});

void test("read-only diff runs compact and --full with zero budgets respected", () => {
  const repo = makeRepo("readonly");
  const compact = runScopeCommand(["--base", repo.base], {
    cwd: repo.dir,
    env: cleanEnv(),
    home: box,
  });
  assert.deepEqual(compact, { status: "handled", exitCode: 0, stdout: "action: ok\n", stderr: "" });

  const full = runScopeCommand(
    [
      "--base",
      repo.base,
      "--head",
      repo.head,
      "--max-files",
      "0",
      "--max-lines",
      "0",
      "--expect",
      "docs/**",
      "--full",
    ],
    { cwd: repo.dir, env: cleanEnv(), home: box },
  );
  assert.equal(full.status, "handled");
  assert.equal(full.exitCode, 0);
  assert.equal(full.stderr, "");
  const lines = full.stdout.split("\n");
  assert.ok(
    lines.some((line) => line.startsWith("base: ")),
    full.stdout,
  );
  assert.ok(lines.includes("files: 1/0"), full.stdout);
  assert.ok(lines.includes("lines: 1/0"), full.stdout);
  assert.ok(lines.includes("outside --expect: src/app.ts"), full.stdout);
  assert.ok(
    lines.includes(
      "action: trim: ask the implementer to justify or drop: src/app.ts; over budget: files 1>0, lines 1>0",
    ),
    full.stdout,
  );
});

void test("unsafe base, invalid --expect glob, and non-UTF-8 diff paths silently defer", () => {
  const repo = makeRepo("edge-defers");
  expectDefer(["--base", "..main"], repo.dir, "scope unsafe base needs Python");
  expectDefer(["--base=-main"], repo.dir, "scope unsafe base needs Python");
  expectDefer(["--base", "a b"], repo.dir, "scope unsafe base needs Python");
  expectDefer(
    ["--base", repo.base, "--expect", "[z-a]"],
    repo.dir,
    "scope invalid --expect glob needs Python",
  );

  const nonUtf8: Exec = (req: ExecRequest) => {
    if (req.args.includes("rev-parse") && req.args.includes("--is-inside-work-tree")) {
      return { kind: "exit", status: 0, stdout: Buffer.from("true\n"), stderr: Buffer.alloc(0) };
    }
    if (req.args.includes("rev-parse")) {
      return {
        kind: "exit",
        status: 0,
        stdout: Buffer.from(`${repo.head}\n`),
        stderr: Buffer.alloc(0),
      };
    }
    if (req.args.includes("merge-base")) {
      return {
        kind: "exit",
        status: 0,
        stdout: Buffer.from(`${repo.base}\n`),
        stderr: Buffer.alloc(0),
      };
    }
    if (req.args.includes("diff")) {
      return {
        kind: "exit",
        status: 0,
        stdout: Buffer.from([0x31, 0x09, 0x30, 0x09, 0xff, 0x00]),
        stderr: Buffer.alloc(0),
      };
    }
    return { kind: "exit", status: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
  };
  const badPath = runScopeCommand(["--base", repo.base], {
    cwd: repo.dir,
    env: cleanEnv(),
    home: box,
    exec: nonUtf8,
  });
  assert.deepEqual(badPath, { status: "defer", reason: "scope diff needs Python" });
});

void test("git receives GIT_* env vars and missing git returns exit 1", () => {
  const repo = makeRepo("git-env");
  const seen: ExecRequest[] = [];
  const spy: Exec = (req) => {
    seen.push(req);
    return { kind: "error", message: "spawn git ENOENT" };
  };
  const res = runScopeCommand(["--base", repo.base], {
    cwd: repo.dir,
    env: { ...cleanEnv(), GIT_INDEX_FILE: "/tmp/custom-idx" },
    home: box,
    exec: spy,
  });
  assert.deepEqual(res, {
    status: "handled",
    exitCode: 1,
    stdout: "error: git not found\naction: install git, then rerun scope\n",
    stderr: "",
  });
  assert.equal(seen[0]?.env.GIT_INDEX_FILE, "/tmp/custom-idx");
});

void test("empty --head and non-git dir return exit 1 without crashing", () => {
  const repo = makeRepo("head-empty");
  const emptyHead = runScopeCommand(["--base", repo.base, "--head", ""], {
    cwd: repo.dir,
    env: cleanEnv(),
    home: box,
  });
  assert.deepEqual(emptyHead, {
    status: "handled",
    exitCode: 1,
    stdout:
      "action: pass --head with a full commit SHA available in the repository and rerun scope\n",
    stderr: "",
  });

  const plain = join(box, "plain");
  mkdirSync(plain, { recursive: true });
  const nonGit = runScopeCommand(["--base", "main"], {
    cwd: plain,
    env: { ...cleanEnv(), GIT_CEILING_DIRECTORIES: box },
    home: box,
  });
  assert.deepEqual(nonGit, {
    status: "handled",
    exitCode: 1,
    stdout: "error: not a git repository\naction: run scope inside the target repo\n",
    stderr: "",
  });
});

void test("untracked dangling symlink and directory count as 0 lines", () => {
  const repo = makeRepo("untracked-special");
  symlinkSync(join(box, "missing-target"), join(repo.dir, "dangling.tmp"));
  mkdirSync(join(repo.dir, "empty-dir"));
  writeFileSync(join(repo.dir, "bin.log"), Buffer.from([0x00, 0x0a, 0x0a]));
  const res = runScopeCommand(["--base", repo.base, "--full"], {
    cwd: repo.dir,
    env: cleanEnv(),
    home: box,
  });
  assert.equal(res.status, "handled");
  assert.equal(res.exitCode, 0);
  const lines = res.stdout.split("\n");
  assert.ok(lines.includes("stray: bin.log, dangling.tmp"), res.stdout);
  assert.ok(lines.includes("lines: 1"), res.stdout);
});

const receipt = [
  "--base",
  "HEAD",
  "--ref",
  "item-7",
  "--author",
  "claude:claude-opus-5-5@high",
  "--author-role",
  "implementer",
];
const task = [
  "--base",
  "HEAD",
  "--task",
  "implementation",
  "--risk",
  "high",
  "--role",
  "orchestrator",
  "--outcome",
  "done",
  "--stop",
  "blocked",
];
const invoke = (cwd: string, args: string[]) =>
  runScopeCommand(args, { cwd, home: box, env: { ...cleanEnv(), AO_HOST_ID: "fixture" } });
const policyHeader = "# Orchestration policy\n\n";
const delegate = policyHeader + '- Surface: {"delegate_high_risk": true}\n';

for (const name of ["subdir", "wt-123456", "ordinary"]) {
  void test(`scope R1 receipt repository ${name}`, () => {
    const repo = makeRepo(
      name,
      name === "subdir" ? policyHeader + "- Repo-name: canonical-name\n" : undefined,
    );
    const path = join(box, name + ".jsonl");
    const assets = join(box, name + ".yaml");
    writeFileSync(
      assets,
      "preferences:\n  ledger:\n    repo_aliases:\n      wt-123456: wt-123456\n",
    );
    const result = invoke(join(repo.dir, "src"), [
      ...receipt,
      "--assets",
      assets,
      "--ledger",
      path,
    ]);
    assert.equal(result.status, "handled");
    assert.equal(result.exitCode, 0, result.stdout);
    assert.equal(
      (JSON.parse(readFileSync(path, "utf8")) as { repo: string }).repo,
      name === "subdir" ? "canonical-name" : name,
    );
  });
}

for (const [name, policy] of [
  [
    "bad-phases",
    policyHeader + '- Surface: {"delegate_high_risk": true, "orchestrator_min_phases": "bad"}\n',
  ],
  ["zero-phases", policyHeader + '- Surface: {"orchestrator_min_phases": 0}\n'],
  ["bad-tag", delegate + "- Owner-language: not a valid tag!\n"],
] as const) {
  void test(`scope R1 handles ${name} without touching storage`, () => {
    const repo = makeRepo(name, policy);
    const before = tree(box);
    const result = invoke(repo.dir, [...task, ...receipt.slice(2)]);
    assert.equal(result.status, "handled");
    assert.equal(result.exitCode, name === "bad-tag" ? 0 : 1);
    assert.deepEqual(tree(box), before);
  });
}

void test("scope R1 task reads the top-level policy even with a nested override", () => {
  const repo = makeRepo("nested", delegate + "- Owner-language: es-CO\n");
  const sub = join(repo.dir, "src");
  mkdirSync(join(sub, ".agents"));
  writeFileSync(
    join(sub, ".agents/orchestration.md"),
    policyHeader + '- Surface: {"delegate_high_risk": false}\n',
  );
  for (const result of [invoke(sub, task), invoke(repo.dir, [...task, "--repo", sub])]) {
    assert.equal(result.status, "handled");
    assert.ok(result.stdout.includes("OWNER_LANGUAGE: es-CO"), result.stdout);
  }
});

for (const variant of ["different", "version", "external", "unrelated", "canonical"]) {
  void test(`scope R1 prior identity ${variant}`, () => {
    const repo = makeRepo("identity-" + variant);
    const ledger = join(box, variant + ".jsonl");
    const name = "identity-" + variant;
    const ref = variant === "different" || variant === "unrelated" ? "other" : "item-7";
    const id = {
      version: variant === "version" ? 2 : 1,
      kind: "local",
      namespace: name,
      local_id: variant === "unrelated" ? ref : "item-7",
      ...(variant === "external" ? { external: "unverified" } : {}),
    };
    writeFileSync(
      ledger,
      JSON.stringify({ event: "implementation", repo: name, ref, ref_identity: id }) + "\n",
    );
    const before = tree(box);
    const result = invoke(repo.dir, [...receipt, "--ledger", ledger]);
    if (variant === "unrelated" || variant === "canonical") {
      assert.equal(result.status, "handled");
      assert.equal(result.exitCode, 0);
      if (variant === "unrelated") {
        const lines = readFileSync(ledger, "utf8").trim().split("\n");
        const appended = JSON.parse(lines.at(-1) ?? "{}") as Record<string, unknown>;
        assert.deepEqual(Object.keys(appended).slice(0, 10), [
          "event",
          "repo",
          "ref",
          "base",
          "head",
          "role",
          "provider",
          "model",
          "effort",
          "family",
        ]);
      }
    } else {
      assert.deepEqual(result, { status: "defer", reason: "scope receipt identity" });
      assert.deepEqual(tree(box), before);
    }
  });
}
