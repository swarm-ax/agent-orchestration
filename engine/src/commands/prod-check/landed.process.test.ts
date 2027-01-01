import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../../tooling/process-timeout.fixture.ts";
import { PyInt } from "../landing/forge/py-json.ts";
import { runProdCheck } from "./entry.ts";
import { productionAssetsSnapshot } from "./host.ts";
import { createNumberSnapshot, prodRemoteValue } from "./remote-value.ts";

process.env.TZ = "UTC";
const ORCH = new URL("../../../../skills/agent-orchestration/scripts/orch.py", import.meta.url)
  .pathname;
const ENGINE_CLI = new URL("../../cli.ts", import.meta.url).pathname;
const NOW = "2026-12-20T12:00:00Z";
const PROD = "## Orchestration\n- Prod: prod.example\n";

function git(cwd: string, env: NodeJS.ProcessEnv, ...args: string[]): string {
  const result = spawnSync(
    "git",
    [
      "-c",
      "maintenance.auto=0",
      "-c",
      "gc.auto=0",
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      ...args,
    ],
    { cwd, env, encoding: "utf8", timeout: PROCESS_HANG_TIMEOUT_MS },
  );
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

function makeEnv(home: string): NodeJS.ProcessEnv {
  return {
    HOME: home,
    PATH: process.env.PATH,
    AGENT_ORCHESTRATION_ASSETS: join(home, "assets.yaml"),
    PYTHONDONTWRITEBYTECODE: "1",
    LANG: "C.UTF-8",
    TZ: "UTC",
  };
}

function initRepo(dir: string, env: NodeJS.ProcessEnv, policy = PROD): string {
  mkdirSync(join(dir, ".agents"), { recursive: true });
  writeFileSync(join(dir, "AGENTS.md"), policy);
  writeFileSync(join(dir, "assets.yaml"), "preferences: {}\n");
  git(dir, env, "init", "-q", "-b", "main");
  git(dir, env, "remote", "add", "origin", "https://example.invalid/repo.git");
  git(dir, env, "commit", "--allow-empty", "-qm", "base");
  git(dir, env, "update-ref", "refs/remotes/origin/main", "HEAD");
  git(dir, env, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  return git(dir, env, "rev-parse", "HEAD");
}

function stripVolatile(dir: string): unknown[] {
  const file = join(dir, "ledger.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const row = JSON.parse(line) as Record<string, unknown>;
      delete row.host_id;
      delete row.idempotency_key;
      return row;
    });
}

function readGates(dir: string): string | undefined {
  const file = join(dir, "ledger.jsonl.gates.json");
  return existsSync(file) ? readFileSync(file, "utf8") : undefined;
}

function withPair(
  setup: (dir: string, env: NodeJS.ProcessEnv) => string[],
  check: { exitCode: number; includes?: string; notIncludes?: string; writes?: boolean },
): void {
  const root = mkdtempSync(join(tmpdir(), "prod-check-landed-"));
  try {
    const tsDir = join(root, "ts", "repo");
    const pyDir = join(root, "py", "repo");
    mkdirSync(tsDir, { recursive: true });
    const tsEnv = makeEnv(tsDir);
    const flags = setup(tsDir, tsEnv);
    mkdirSync(join(root, "py"), { recursive: true });
    cpSync(tsDir, pyDir, { recursive: true });
    const pyEnv = makeEnv(pyDir);

    const normalize = (text: string, home: string) => text.replaceAll(home, "<HOME>");
    const actual = runProdCheck([...flags, "--now", NOW], {
      cwd: tsDir,
      assetsPath: tsEnv.AGENT_ORCHESTRATION_ASSETS ?? "",
      env: tsEnv,
    });
    assert.equal(actual.status, "handled", JSON.stringify(actual));

    const flagsFor = (home: string) => flags.map((arg) => arg.replaceAll(tsDir, home));
    const oracle = spawnSync("python3", [ORCH, "prod-check", ...flagsFor(pyDir), "--now", NOW], {
      cwd: pyDir,
      env: pyEnv,
      encoding: "utf8",
      timeout: PROCESS_HANG_TIMEOUT_MS,
    });
    assert.ifError(oracle.error);
    assert.equal(oracle.status, check.exitCode, oracle.stdout + oracle.stderr);
    assert.equal(actual.exitCode, oracle.status);
    assert.equal(normalize(actual.stdout, tsDir), normalize(oracle.stdout, pyDir));
    assert.equal(normalize(actual.stderr, tsDir), normalize(oracle.stderr, pyDir));
    if (check.includes !== undefined)
      assert.ok(actual.stdout.includes(check.includes), actual.stdout);
    if (check.notIncludes !== undefined)
      assert.ok(!actual.stdout.includes(check.notIncludes), actual.stdout);

    if (check.writes === false) {
      assert.equal(readGates(tsDir), undefined);
      assert.equal(readGates(pyDir), undefined);
    } else {
      assert.equal(readGates(tsDir), readGates(pyDir));
      assert.deepEqual(stripVolatile(tsDir), stripVolatile(pyDir));
    }

    // Proof under AO_ALLOW_PYTHON=0 via the real engine CLI entrypoint.
    const cliDir = join(root, "cli", "repo");
    mkdirSync(join(root, "cli"), { recursive: true });
    cpSync(pyDir, cliDir, { recursive: true });
    for (const name of ["ledger.jsonl", "ledger.jsonl.gates.json"])
      rmSync(join(cliDir, name), { force: true });
    const cli = spawnSync(
      process.execPath,
      [ENGINE_CLI, "prod-check", ...flagsFor(cliDir), "--now", NOW],
      {
        cwd: cliDir,
        env: { ...makeEnv(cliDir), AO_ENGINE: "ts", AO_ALLOW_PYTHON: "0" },
        encoding: "utf8",
        timeout: PROCESS_HANG_TIMEOUT_MS,
      },
    );
    assert.ifError(cli.error);
    assert.equal(cli.status, check.exitCode, cli.stdout + cli.stderr);
    assert.equal(normalize(cli.stdout, cliDir), normalize(oracle.stdout, pyDir));
    assert.equal(normalize(cli.stderr, cliDir), normalize(oracle.stderr, pyDir));
    if (check.writes === false) assert.equal(readGates(cliDir), undefined);
    else {
      assert.equal(readGates(cliDir), readGates(pyDir));
      assert.deepEqual(stripVolatile(cliDir), stripVolatile(pyDir));
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

void test("non-git checkout holds with Git checkout action", () =>
  withPair(
    (dir) => {
      writeFileSync(join(dir, "AGENTS.md"), PROD);
      writeFileSync(join(dir, "assets.yaml"), "preferences: {}\n");
      return ["--target", "prod.example", "--landed"];
    },
    { exitCode: 3, includes: "Git checkout" },
  ));

void test("missing remotes holds with git remote add action", () =>
  withPair(
    (dir, env) => {
      initRepo(dir, env);
      git(dir, env, "remote", "remove", "origin");
      return ["--target", "prod.example", "--landed"];
    },
    { exitCode: 3, includes: "git remote add" },
  ));

void test("non-origin remote only holds and names upstream", () =>
  withPair(
    (dir, env) => {
      initRepo(dir, env);
      git(dir, env, "remote", "remove", "origin");
      git(dir, env, "remote", "add", "upstream", "https://example.invalid/repo.git");
      git(dir, env, "update-ref", "refs/remotes/upstream/main", "HEAD");
      git(dir, env, "symbolic-ref", "refs/remotes/upstream/HEAD", "refs/remotes/upstream/main");
      return ["--target", "prod.example", "--landed"];
    },
    { exitCode: 3, includes: "remotes: upstream" },
  ));

void test("origin without default ref does not fall back to upstream", () =>
  withPair(
    (dir, env) => {
      initRepo(dir, env);
      git(dir, env, "symbolic-ref", "--delete", "refs/remotes/origin/HEAD");
      git(dir, env, "remote", "add", "upstream", "https://example.invalid/repo.git");
      git(dir, env, "update-ref", "refs/remotes/upstream/main", "HEAD");
      git(dir, env, "symbolic-ref", "refs/remotes/upstream/HEAD", "refs/remotes/upstream/main");
      return ["--target", "prod.example", "--landed"];
    },
    { exitCode: 3, includes: "git remote set-head origin --auto", notIncludes: "set-branches" },
  ));

void test("multiple remotes without origin hold and list all remotes", () =>
  withPair(
    (dir, env) => {
      initRepo(dir, env);
      git(dir, env, "remote", "remove", "origin");
      for (const remote of ["upstream", "contrib"]) {
        git(dir, env, "remote", "add", remote, "https://example.invalid/repo.git");
        git(dir, env, "update-ref", `refs/remotes/${remote}/main`, "HEAD");
        git(dir, env, "symbolic-ref", `refs/remotes/${remote}/HEAD`, `refs/remotes/${remote}/main`);
      }
      return ["--target", "prod.example", "--landed"];
    },
    { exitCode: 3, includes: "remotes: contrib, upstream" },
  ));

void test("single-branch checkout names set-branches recovery", () =>
  withPair(
    (dir, env) => {
      const origin = join(dir, "origin");
      mkdirSync(origin);
      const canonical = initRepo(origin, env);
      git(origin, env, "checkout", "-qb", "topic");
      git(origin, env, "commit", "--allow-empty", "-qm", "topic");
      git(origin, env, "checkout", "-q", "main");
      const bare = join(dir, "remote.git");
      const single = join(dir, "single");
      git(dir, env, "clone", "-q", "--bare", origin, bare);
      git(dir, env, "clone", "-q", "--single-branch", "-b", "topic", `file://${bare}`, single);
      writeFileSync(join(single, "AGENTS.md"), PROD);
      writeFileSync(join(dir, "assets.yaml"), "preferences: {}\n");
      return ["--repo", single, "--target", "prod.example", "--landed", "--revision", canonical];
    },
    { exitCode: 3, includes: "git remote set-branches --add origin '*'" },
  ));

void test("missing 40-char revision mentions commit that landed", () =>
  withPair(
    (dir, env) => {
      initRepo(dir, env);
      return ["--target", "prod.example", "--landed", "--revision", "a".repeat(40)];
    },
    { exitCode: 3, includes: "commit that landed" },
  ));

void test("uppercase hex revision matching landed commit passes", () =>
  withPair(
    (dir, env) => {
      const base = initRepo(dir, env);
      return ["--target", "prod.example", "--landed", "--revision", base.toUpperCase()];
    },
    { exitCode: 0, includes: "remote: origin (source: default)", writes: false },
  ));

void test("shallow checkout explains how to deepen", () =>
  withPair(
    (dir, env) => {
      const upstream = join(dir, "upstream");
      mkdirSync(upstream);
      const base = initRepo(upstream, env);
      git(upstream, env, "commit", "--allow-empty", "-qm", "new");
      const shallow = join(dir, "shallow");
      git(dir, env, "clone", "-q", "--depth=1", `file://${upstream}`, shallow);
      writeFileSync(join(shallow, "AGENTS.md"), PROD);
      writeFileSync(join(dir, "assets.yaml"), "preferences: {}\n");
      return ["--repo", shallow, "--target", "prod.example", "--landed", "--revision", base];
    },
    { exitCode: 3, includes: "git fetch --unshallow" },
  ));

void test("empty explicit --remote holds with exact repr", () =>
  withPair(
    (dir, env) => {
      initRepo(dir, env);
      return ["--target", "prod.example", "--landed", "--remote", ""];
    },
    { exitCode: 3, includes: "remote '' unavailable" },
  ));

void test("missing preference remote and Prod-remote precedence hold with telemetry", () =>
  withPair(
    (dir, env) => {
      initRepo(dir, env, PROD + "- Prod-remote: repo-missing\n");
      writeFileSync(join(dir, "assets.yaml"), "preferences: {prod_remote: global-missing}\n");
      return ["--target", "prod.example", "--landed"];
    },
    { exitCode: 3, includes: "remote: repo-missing (source: Prod-remote)" },
  ));

for (const [label, yaml, expected] of [
  ["string", "preferences: {prod_remote: missing}\n", "remote 'missing' unavailable"],
  ["integer", "preferences: {prod_remote: 123}\n", "remote 123 unavailable"],
  ["boolean", "preferences: {prod_remote: true}\n", "remote True unavailable"],
  ["list", "preferences: {prod_remote: [a, b]}\n", "remote ['a', 'b'] unavailable"],
  ["float", "preferences: {prod_remote: 1.25}\n", "remote 1.25 unavailable"],
  ["float list", "preferences: {prod_remote: [1.25]}\n", "remote [1.25] unavailable"],
  ["whole float", "preferences: {prod_remote: 1.0}\n", "remote 1.0 unavailable"],
  ["negative zero float", "preferences: {prod_remote: -0.0}\n", "remote -0.0 unavailable"],
  [
    "unsafe integer",
    "preferences: {prod_remote: 9007199254740993}\n",
    "remote 9007199254740993 unavailable",
  ],
  [
    "nested numeric dict",
    "preferences: {prod_remote: {a: 1.0, b: [1.25, 9007199254740993]}}\n",
    "remote {'a': 1.0, 'b': [1.25, 9007199254740993]} unavailable",
  ],
  [
    "large whole float",
    "preferences: {prod_remote: 9007199254740993.0}\n",
    "remote 9007199254740992.0 unavailable",
  ],
  [
    "unsafe integer with unrelated unsafe integer",
    "preferences: {prod_remote: 9007199254740993, board: {thread_id_max_chars: 9007199254740995}}\n",
    "remote 9007199254740993 unavailable",
  ],
  [
    "nested prod_remote shadowed in sibling mapping",
    "preferences:\n  board:\n    prod_remote: 9007199254740999\n  prod_remote: [9007199254740993.0, 9007199254740995]\n",
    "remote [9007199254740992.0, 9007199254740995] unavailable",
  ],
] as const) {
  void test(`non-matching preferences.prod_remote ${label} holds identically`, () =>
    withPair(
      (dir, env) => {
        initRepo(dir, env);
        writeFileSync(join(dir, "assets.yaml"), yaml);
        return ["--target", "prod.example", "--landed"];
      },
      { exitCode: 3, includes: expected },
    ));
}

void test("prodRemoteValue uses the single openAssets snapshot even after mutation or removal", () => {
  const root = mkdtempSync(join(tmpdir(), "prod-check-snapshot-"));
  try {
    const assetsPath = join(root, "assets.yaml");
    writeFileSync(
      assetsPath,
      "preferences:\n  prod_changes: ask\n  prod_remote: 9007199254740993\n",
    );
    const scope = { cwd: root, assetsPath, env: makeEnv(root) };
    const numbers = createNumberSnapshot();
    const assets = productionAssetsSnapshot(assetsPath, scope, numbers.hooks).map;

    // Overwrite and then remove assets.yaml before calling prodRemoteValue.
    writeFileSync(
      assetsPath,
      "preferences:\n  prod_changes: delegate\n  prod_remote: 9007199254740995\n",
    );
    const prefs = assets.get("preferences");
    assert.ok(prefs instanceof Map);
    assert.equal(prefs.get("prod_changes"), "ask");
    const mutated = prodRemoteValue(assets, numbers);
    assert.ok(mutated instanceof PyInt);
    assert.equal(String(mutated), "9007199254740993");

    rmSync(assetsPath);
    const removed = prodRemoteValue(assets, numbers);
    assert.ok(removed instanceof PyInt);
    assert.equal(String(removed), "9007199254740993");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

void test("atomic assets.yaml alias swap during landed git query still records old-scope", () => {
  const root = mkdtempSync(join(tmpdir(), "prod-check-alias-swap-"));
  try {
    const realGit = spawnSync("which", ["git"], { encoding: "utf8" }).stdout.trim();
    assert.ok(realGit !== "");
    for (const label of ["ts", "py"] as const) {
      const dir = join(root, label, "repo");
      const bin = join(root, label, "bin");
      mkdirSync(dir, { recursive: true });
      mkdirSync(bin, { recursive: true });
      const env = makeEnv(dir);
      initRepo(dir, env);
      writeFileSync(
        join(dir, "assets.yaml"),
        "preferences:\n  ledger:\n    repo_aliases:\n      repo: old-scope\n",
      );
      writeFileSync(
        join(dir, "assets.next.yaml"),
        "preferences:\n  ledger:\n    repo_aliases:\n      repo: new-scope\n",
      );
      const shim = join(bin, "git");
      writeFileSync(
        shim,
        `#!/bin/sh
if [ "$1" = "rev-parse" ] && [ "$2" = "--is-inside-work-tree" ] && [ -f ${JSON.stringify(join(dir, "assets.next.yaml"))} ]; then
  mv -f ${JSON.stringify(join(dir, "assets.next.yaml"))} ${JSON.stringify(join(dir, "assets.yaml"))}
fi
exec ${JSON.stringify(realGit)} "$@"
`,
      );
      chmodSync(shim, 0o755);
      const shimEnv = { ...env, PATH: `${bin}:${env.PATH ?? ""}` };
      const flags = ["--target", "prod.example", "--landed", "--revision", "main", "--now", NOW];
      if (label === "ts") {
        const result = runProdCheck(flags, {
          cwd: dir,
          assetsPath: env.AGENT_ORCHESTRATION_ASSETS ?? "",
          env: shimEnv,
        });
        assert.equal(result.status, "handled", JSON.stringify(result));
        assert.equal(result.exitCode, 3);
      } else {
        const oracle = spawnSync("python3", [ORCH, "prod-check", ...flags], {
          cwd: dir,
          env: shimEnv,
          encoding: "utf8",
          timeout: PROCESS_HANG_TIMEOUT_MS,
        });
        assert.ifError(oracle.error);
        assert.equal(oracle.status, 3, oracle.stderr);
      }
      assert.ok(readFileSync(join(dir, "assets.yaml"), "utf8").includes("new-scope"));
      const rows = stripVolatile(dir) as Array<Record<string, unknown>>;
      const [row] = rows;
      assert.equal(rows.length, 1, `${label} ledger rows: ${JSON.stringify(rows)}`);
      assert.ok(row !== undefined);
      assert.equal(row.reason, "landed-unverified");
      assert.ok(
        typeof row.ref === "string" && row.ref.startsWith("old-scope/"),
        `${label} recorded wrong ref scope: ${JSON.stringify(row)}`,
      );
      const gates = readGates(dir);
      assert.ok(
        gates !== undefined && gates.includes("prod-check:old-scope/"),
        `${label} gates index: ${gates}`,
      );
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
