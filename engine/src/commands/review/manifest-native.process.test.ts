// Compiled native binary row-equality test for review-round candidate_manifest_sha256 on dirty trees.
// Exercises untracked/ignored subdirectories, binary edits, deletions, chmod, and symlinks so any
// scriptc coercion bug in defaultCheckIgnore (or silent omission in attachManifest) fails loudly.
import assert from "node:assert/strict";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { buildNativeProbe } from "../../../tooling/parity/native-probe.ts";
import { PROCESS_HANG_TIMEOUT_MS, spawnSync } from "../../../tooling/process-timeout.fixture.ts";
import { isHexSha } from "./manifest-git.ts";

const engine = fileURLToPath(new URL("../../..", import.meta.url));
const repoRoot = fileURLToPath(new URL("../../../..", import.meta.url));
const cliEntry = fileURLToPath(new URL("../../cli.ts", import.meta.url));
const probeEntry = join(engine, "tooling", "parity", "manifest-native-probe.ts");
const skillDir = join(repoRoot, "skills", "agent-orchestration");
const pythonCli = join(skillDir, "scripts", "orch.py");
const nativeBin = process.env.AO_TEST_NATIVE_BIN;
const CLANG = spawnSync("sh", ["-c", "command -v clang"]).status === 0;
const NOW = "2026-12-26T10:00:00Z";

type Row = Record<string, unknown>;

interface Fixture {
  readonly cwd: string;
  readonly base: string;
  readonly head: string;
}

function git(cwd: string, ...args: string[]): string {
  const res = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.invalid",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.invalid",
      LC_ALL: "C.UTF-8",
    },
  });
  assert.equal(res.status, 0, `git ${args.join(" ")} failed: ${res.stderr}`);
  return res.stdout.trim();
}

function makeDirtyFixtures(root: string): {
  readonly workingTree: Fixture;
  readonly indexless: Fixture;
} {
  const repo = join(root, "repo");
  mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "keep.txt"), "base-keep\n");
  writeFileSync(join(repo, "remove.txt"), "base-remove\n");
  writeFileSync(join(repo, "exec.sh"), "#!/bin/sh\necho hi\n");
  writeFileSync(join(repo, ".gitignore"), "ignored_dir/\n");
  symlinkSync("target-a", join(repo, "link"));
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "base");
  const base = git(repo, "rev-parse", "HEAD");

  writeFileSync(join(repo, "keep.txt"), "head-keep\n");
  git(repo, "commit", "-q", "-am", "head");
  const head = git(repo, "rev-parse", "HEAD");

  // Dirty working tree with untracked and ignored subdirectories, binary edit, deletion, chmod, symlink.
  writeFileSync(join(repo, "keep.txt"), Buffer.from("\0dirty-edit\n"));
  unlinkSync(join(repo, "remove.txt"));
  chmodSync(join(repo, "exec.sh"), 0o755);
  unlinkSync(join(repo, "link"));
  symlinkSync("target-b", join(repo, "link"));
  mkdirSync(join(repo, ".agents"), { recursive: true });
  writeFileSync(join(repo, ".agents", "note.md"), "untracked-dir-file\n");
  mkdirSync(join(repo, "ignored_dir"), { recursive: true });
  writeFileSync(join(repo, "ignored_dir", "ignored.txt"), "ignored\n");

  // Indexless checkout with untracked .agents/ directory matching replay layout.
  const indexless = join(root, "indexless");
  mkdirSync(join(indexless, ".git"), { recursive: true });
  copyFileSync(join(repo, ".git", "config"), join(indexless, ".git", "config"));
  cpSync(join(repo, ".git", "objects"), join(indexless, ".git", "objects"), { recursive: true });
  cpSync(join(repo, ".git", "refs"), join(indexless, ".git", "refs"), { recursive: true });
  writeFileSync(join(indexless, ".git", "HEAD"), `${head}\n`);
  writeFileSync(join(indexless, "AGENTS.md"), "# agents\n");
  mkdirSync(join(indexless, ".agents"), { recursive: true });
  writeFileSync(join(indexless, ".agents", "note.md"), "untracked-dir-file\n");

  return {
    workingTree: { cwd: repo, base, head },
    indexless: { cwd: indexless, base, head },
  };
}

function makePythonStubDir(root: string): string {
  const dir = join(root, "stub-bin");
  mkdirSync(dir, { recursive: true });
  const script = "#!/bin/sh\necho 'unexpected python fallback' >&2\nexit 97\n";
  for (const name of ["python3", "python"]) {
    const file = join(dir, name);
    writeFileSync(file, script);
    chmodSync(file, 0o755);
  }
  return dir;
}

function normalizeRows(ledgerPath: string): { readonly rows: Row[]; readonly reviewRow: Row } {
  const lines = readFileSync(ledgerPath, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "");
  assert.ok(lines.length >= 1, `expected at least 1 ledger row, got ${lines.length}`);
  const rows = lines.map((line) => {
    const row = JSON.parse(line) as Row;
    const copy: Row = { ...row };
    const key = copy.idempotency_key;
    if (key !== undefined) {
      assert.ok(typeof key === "string" && isHexSha(key, 32));
      delete copy.idempotency_key;
    }
    return copy;
  });
  const reviewRow = rows.find((row) => row.event === "review-round");
  assert.ok(reviewRow !== undefined, `missing review-round row in ${JSON.stringify(rows)}`);
  return { rows, reviewRow };
}

function runReviewRound(
  root: string,
  lane: string,
  file: string,
  lead: readonly string[],
  fixture: Fixture,
  extraEnv: NodeJS.ProcessEnv,
): {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly rows: Row[];
  readonly row: Row;
} {
  const home = join(root, `home-${lane}`);
  const state = join(home, ".config", "agent-orchestration");
  mkdirSync(state, { recursive: true });
  const ledger = join(state, "ledger.jsonl");
  const assets = join(state, "assets.yaml");
  const catalog = join(state, "catalog.local.yaml");
  writeFileSync(ledger, "");
  writeFileSync(assets, "providers: {}\n");
  writeFileSync(catalog, "models: {}\n");
  const argv = [
    ...lead,
    "--repo-dir",
    fixture.cwd,
    "--repo",
    "widget",
    "--ref",
    "PR-7",
    "--base",
    fixture.base,
    "--head",
    fixture.head,
    "--run-id",
    "r1",
    "--result",
    "clean",
    "--evidence",
    "tests-pass",
    "--now",
    NOW,
    "--ledger",
    ledger,
    "--assets",
    assets,
    "--catalog",
    catalog,
  ];
  const res = spawnSync(file, argv, {
    cwd: fixture.cwd,
    encoding: "utf8",
    timeout: PROCESS_HANG_TIMEOUT_MS,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: home,
      TMPDIR: home,
      AO_REQUIRE_ENGINE_SANDBOX: "1",
      AO_ENGINE_TELEMETRY: "0",
      AO_SKILL_DIR: skillDir,
      AO_PYTHON_CLI: pythonCli,
      AO_HOST_ID: "fixture",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_OPTIONAL_LOCKS: "0",
      LC_ALL: "C.UTF-8",
      ...extraEnv,
    },
  });
  assert.ifError(res.error);
  assert.equal(res.status, 0, `${lane} failed (${res.status}): ${res.stdout}${res.stderr}`);
  const parsed = normalizeRows(ledger);
  return {
    status: res.status,
    stdout: res.stdout,
    stderr: res.stderr,
    rows: parsed.rows,
    row: parsed.reviewRow,
  };
}

function runProbe(
  root: string,
  tag: string,
  binary: string,
  fixture: Fixture,
  stubDir: string,
): Row {
  const out = join(root, `probe-${tag}.json`);
  const res = spawnSync(binary, [fixture.cwd, fixture.base, fixture.head, out], {
    cwd: fixture.cwd,
    encoding: "utf8",
    timeout: PROCESS_HANG_TIMEOUT_MS,
    env: {
      PATH: `${stubDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
      HOME: root,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_OPTIONAL_LOCKS: "0",
      LC_ALL: "C.UTF-8",
    },
  });
  assert.ifError(res.error);
  assert.equal(res.status, 0, `${tag} probe failed (${res.status}): ${res.stdout}${res.stderr}`);
  return JSON.parse(readFileSync(out, "utf8")) as Row;
}

function assertFullBinaryRowParity(
  root: string,
  tag: string,
  binary: string,
  fixture: Fixture,
  stubDir: string,
): void {
  const noPythonEnv: NodeJS.ProcessEnv = {
    PATH: `${stubDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
    AO_ENGINE: "ts",
    AO_ALLOW_PYTHON: "0",
  };
  const py = runReviewRound(
    root,
    `${tag}-py`,
    "python3",
    ["-I", pythonCli, "review-round"],
    fixture,
    {
      AO_ENGINE: "python",
      AO_ALLOW_PYTHON: "1",
    },
  );
  const node = runReviewRound(
    root,
    `${tag}-node`,
    process.execPath,
    [cliEntry, "review-round"],
    fixture,
    noPythonEnv,
  );
  const native = runReviewRound(
    root,
    `${tag}-native`,
    binary,
    ["review-round"],
    fixture,
    noPythonEnv,
  );

  assert.equal(native.stdout, py.stdout, `${tag}: native vs python stdout`);
  assert.equal(native.stderr, py.stderr, `${tag}: native vs python stderr`);
  assert.equal(native.stdout, node.stdout, `${tag}: native vs node stdout`);
  assert.equal(native.stderr, node.stderr, `${tag}: native vs node stderr`);
  const manifest = native.row.candidate_manifest_sha256;
  assert.ok(typeof manifest === "string" && isHexSha(manifest, 64), `${tag}: invalid manifest`);
  assert.deepEqual(native.rows, node.rows, `${tag}: native vs node complete written rows`);
  assert.deepEqual(native.rows, py.rows, `${tag}: native vs python complete written rows`);
}

function listTree(dir: string, prefix = ""): string[] {
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  const out: string[] = [];
  for (const entry of entries) {
    const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
    out.push(entry.isDirectory() ? `${rel}/` : rel);
    if (entry.isDirectory()) out.push(...listTree(join(dir, entry.name), rel));
  }
  return out;
}

function assertEscapeNoWrites(
  root: string,
  tag: string,
  file: string,
  lead: readonly string[],
  fixture: Fixture,
  stubDir: string,
): void {
  const home = join(root, `escape-${tag}`);
  const state = join(home, ".config", "agent-orchestration");
  mkdirSync(state, { recursive: true });
  const ledger = join(state, "ledger.jsonl");
  writeFileSync(ledger, "");
  const beforeFiles = listTree(home);

  const res = spawnSync(
    file,
    [...lead, "--escape-check", fixture.cwd, fixture.base, fixture.head, ledger],
    {
      cwd: fixture.cwd,
      encoding: "utf8",
      timeout: PROCESS_HANG_TIMEOUT_MS,
      env: {
        PATH: `${stubDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
        HOME: home,
        TMPDIR: home,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_OPTIONAL_LOCKS: "0",
        LC_ALL: "C.UTF-8",
      },
    },
  );
  assert.ifError(res.error);
  assert.equal(res.status, 0, `${tag} escape probe failed (${res.status}): ${res.stderr}`);
  assert.equal(res.stderr, "", `${tag}: unexpected stderr`);
  assert.deepEqual(JSON.parse(res.stdout), {
    fromManifestErr: {},
    fromOsErr: {},
    escapedName: "TypeError",
    escapedMessage: "unexpected manifest failure",
    lockCalled: false,
    writeCalled: false,
    writeGuard: null,
  });
  assert.equal(readFileSync(ledger, "utf8"), "", `${tag}: ledger.jsonl must remain 0 bytes`);
  assert.deepEqual(
    listTree(home),
    beforeFiles,
    `${tag}: no lock file, receipt, or state file may be created on escape`,
  );
}

void test("narrowed catch in attachManifest lets unexpected errors escape before lock or write (Node)", (t) => {
  const root = mkdtempSync(join(tmpdir(), "orch-manifest-escape-node-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stubDir = makePythonStubDir(root);
  const fixtures = makeDirtyFixtures(root);
  assertEscapeNoWrites(root, "node", process.execPath, [probeEntry], fixtures.workingTree, stubDir);
});

void test("scriptc-compiled attachManifest writes the exact same candidate_manifest_sha256 row as Node and Python", (t) => {
  // capability: clang is not on PATH, so scriptc cannot build the native probe here
  if (!CLANG) return t.skip("clang is not on PATH, so scriptc cannot build the native probe here");
  const root = mkdtempSync(join(tmpdir(), "orch-manifest-native-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const binary = join(root, "manifest-probe");
  const build = buildNativeProbe(engine, root, probeEntry, binary);
  assert.equal(build.status, 0, `${build.stdout}${build.stderr}`);
  const stubDir = makePythonStubDir(root);
  const fixtures = makeDirtyFixtures(root);
  assertEscapeNoWrites(root, "native", binary, [], fixtures.workingTree, stubDir);
  const noPythonEnv: NodeJS.ProcessEnv = {
    PATH: `${stubDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
    AO_ENGINE: "ts",
    AO_ALLOW_PYTHON: "0",
  };
  for (const [tag, fixture] of [
    ["wt", fixtures.workingTree],
    ["idx", fixtures.indexless],
  ] as const) {
    const py = runReviewRound(
      root,
      `${tag}-py`,
      "python3",
      ["-I", pythonCli, "review-round"],
      fixture,
      { AO_ENGINE: "python", AO_ALLOW_PYTHON: "1" },
    );
    const node = runReviewRound(
      root,
      `${tag}-node`,
      process.execPath,
      [cliEntry, "review-round"],
      fixture,
      noPythonEnv,
    );
    assert.deepEqual(node.rows, py.rows, `${tag}: node vs python complete written rows`);
    const nativeRow = runProbe(root, tag, binary, fixture, stubDir);
    const manifest = nativeRow.candidate_manifest_sha256;
    assert.ok(typeof manifest === "string" && isHexSha(manifest, 64), `${tag}: invalid manifest`);
    assert.deepEqual(
      nativeRow,
      {
        dirty: true,
        base: fixture.base,
        head: fixture.head,
        result: "clean",
        candidate_manifest_sha256: py.row.candidate_manifest_sha256,
      },
      `${tag}: compiled probe written row must match Python and Node candidate_manifest_sha256`,
    );
  }
});

void test("native-safe: compiled orch binary writes the exact same candidate_manifest_sha256 row as Node and Python", (t) => {
  // capability: AO_TEST_NATIVE_BIN is unset
  if (nativeBin === undefined) return t.skip("AO_TEST_NATIVE_BIN is unset");
  const root = mkdtempSync(join(tmpdir(), "orch-manifest-bin-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stubDir = makePythonStubDir(root);
  const fixtures = makeDirtyFixtures(root);
  assertFullBinaryRowParity(root, "bin-wt", nativeBin, fixtures.workingTree, stubDir);
  assertFullBinaryRowParity(root, "bin-idx", nativeBin, fixtures.indexless, stubDir);

  // Expected ManifestError (assume-unchanged) still cleanly omits candidate_manifest_sha256 on all three engines.
  git(fixtures.workingTree.cwd, "update-index", "--assume-unchanged", "keep.txt");
  try {
    const noPythonEnv: NodeJS.ProcessEnv = {
      PATH: `${stubDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
      AO_ENGINE: "ts",
      AO_ALLOW_PYTHON: "0",
    };
    const py = runReviewRound(
      root,
      "bin-au-py",
      "python3",
      ["-I", pythonCli, "review-round"],
      fixtures.workingTree,
      { AO_ENGINE: "python", AO_ALLOW_PYTHON: "1" },
    );
    const node = runReviewRound(
      root,
      "bin-au-node",
      process.execPath,
      [cliEntry, "review-round"],
      fixtures.workingTree,
      noPythonEnv,
    );
    const native = runReviewRound(
      root,
      "bin-au-native",
      nativeBin,
      ["review-round"],
      fixtures.workingTree,
      noPythonEnv,
    );
    assert.equal(Object.hasOwn(native.row, "candidate_manifest_sha256"), false);
    assert.deepEqual(native.rows, node.rows, "bin-au: native vs node complete written rows");
    assert.deepEqual(native.rows, py.rows, "bin-au: native vs python complete written rows");
  } finally {
    git(fixtures.workingTree.cwd, "update-index", "--no-assume-unchanged", "keep.txt");
  }
});
