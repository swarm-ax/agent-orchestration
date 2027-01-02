import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout } from "node:timers/promises";

import { pythonRegex } from "../parity/regex.ts";
import { resetWrite, writeGuard } from "../slice-router/wrote.ts";
import { runSelect } from "./entry.ts";

const ORCH = join(import.meta.dirname, "../../../skills/agent-orchestration/scripts/orch.py");
const ASSETS =
  "version: 1\nproviders:\n  - id: claude\n    status: ok\n  - id: codex\n    status: ok\n";
const ARGS = [
  "--role",
  "reviewer",
  "--ref",
  "github.com/acme/orchard#7",
  "--available",
  "claude:claude-opus-5-5,codex:gpt-6-2-sol",
  "--implementer",
  "claude-opus-5-5",
  "--complexity",
  "standard",
  "--risk",
  "low",
  "--run-id",
  "auto",
  "--rubric",
  "size=1,uncertainty=1,deps=0,consequences=1,verification=1,coordination=0",
];
const FOREIGN = { event: "review-round", repo: "grove", ref: "#7", round: 1, result: "clean" };
const HANDBACK = { event: "handback-receipt", repo: "grove", ref: "#7", result: "ok" };
const TELEMETRY = { event: "quota-sample", repo: "grove", ref: "#7", ts: "2026-01-01T00:00:00Z" };
const STORE = "unstable or unsupported Git object store";
const OTHER = "other rows name the pull request";
const MISSING = { ...FOREIGN, head: "f".repeat(40) };
const IMPLEMENTATION = {
  event: "implementation",
  repo: "grove",
  ref: "#7",
  base: "a".repeat(40),
  head: "b".repeat(40),
  ref_identity: {
    version: 1,
    authority: "github.com",
    repo_path: "acme/grove",
    kind: "pr",
    item_id: "7",
    proof: { fetch: "github.com/acme/grove" },
  },
};
const ANCESTRY = "shallow or grafted Git ancestry";
const mask = (text: string) =>
  text
    .replace(pythonRegex('"ts":"[^"]*"', "g"), '"ts":""')
    .replace(pythonRegex("[0-9a-f]{32}", "g"), "ID");

type Case = {
  name: string;
  shape?:
    | "linked-shallow"
    | "shared"
    | "private-grafts"
    | "shallow"
    | "grafts"
    | "linked"
    | "linked-grafts"
    | "tip"
    | "partial"
    | "subdirectory";
  dangling?: "shallow" | "info/grafts";
  row?: Record<string, unknown>;
  defer?: string;
  beforeWrite?: "shallow" | "info/grafts";
  oracleHold?: true;
  implementation?: true;
  packCount?: number;
  count?: number;
  countRow?: Record<string, unknown>;
  extraRows?: Record<string, unknown>[];
  expectAdvisory?: boolean;
  present?: "base" | "head";
  mutation?: "unshallow" | "loose" | "pack";
  override?: string;
  config?: string;
};

function fixture(root: string, spec: Case) {
  const home = join(root, "home");
  const original = join(root, "original");
  const work = join(root, "work");
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    XDG_STATE_HOME: join(home, "state"),
    TZ: process.env.TZ,
    LANG: "C.UTF-8",
    GIT_CONFIG_NOSYSTEM: "1",
    AO_HOST_ID: "test",
    AGENT_ORCHESTRATION_ASSETS: join(home, "assets.yaml"),
  };
  const git = (cwd: string, ...args: string[]) =>
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Tester",
        "-c",
        "user.email=test@example.invalid",
        "-c",
        "maintenance.auto=false",
        "-c",
        "gc.auto=0",
        ...args,
      ],
      {
        cwd,
        env,
        encoding: "utf8",
      },
    ).trim();
  const policy = (name: string) => `## Orchestration\n\n- Repo-name: ${name}\n`;
  mkdirSync(home, { recursive: true });
  writeFileSync(env.AGENT_ORCHESTRATION_ASSETS, ASSETS);
  const ledger = join(home, "ledger.jsonl");

  git(root, "init", "-q", "-b", "main", original);
  const cap = spec.oracleHold ? '- Review-options: {"max_rounds": 1}\n' : "";
  const shallow = spec.shape === "shallow" || spec.shape === "linked-shallow";
  if (shallow) {
    writeFileSync(join(original, "AGENTS.md"), policy("grove") + cap);
    git(original, "add", ".");
    git(original, "commit", "-qm", "old name");
  }
  writeFileSync(join(original, "AGENTS.md"), policy("orchard") + cap);
  if (spec.shape === "subdirectory") {
    mkdirSync(join(original, "sub"));
    writeFileSync(join(original, "sub/AGENTS.md"), policy("grove") + cap);
  }
  git(original, "add", ".");
  git(original, "commit", "-qm", "base");
  git(original, "commit", "-qm", "head", "--allow-empty");
  const head = git(original, "rev-parse", "HEAD");
  const side = join(root, "side");
  git(original, "worktree", "add", "-qb", "side", side, "HEAD^");
  writeFileSync(join(side, "AGENTS.md"), policy("grove"));
  git(side, "commit", "-qam", "foreign name");
  const common =
    spec.shape === "linked-shallow"
      ? join(root, "clone")
      : shallow || spec.shape === "shared"
        ? work
        : original;
  if (shallow) git(root, "clone", "-q", "--depth=1", `file://${original}`, common);
  if (spec.shape === "shared") git(root, "clone", "-q", "--shared", original, work);
  if (common !== work) git(common, "worktree", "add", "-q", "--detach", work, head);
  git(
    work,
    "remote",
    ...(common !== original ? ["set-url", "origin"] : ["add", "origin"]),
    "https://github.com/acme/orchard.git",
  );
  if (spec.shape === "tip") {
    git(work, "update-ref", "refs/remotes/origin/main", git(side, "rev-parse", "HEAD"));
    git(work, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  }
  if (spec.shape === "partial") git(work, "config", "remote.origin.promisor", "true");
  const grafts = () => writeFileSync(join(common, ".git/info/grafts"), head + "\n");
  if (spec.shape === "grafts" || spec.shape === "linked-grafts") grafts();
  if (spec.dangling !== undefined)
    symlinkSync(join(root, "absent"), join(common, ".git", spec.dangling));
  const repoRoot = spec.shape === "grafts" ? original : work;
  const cwd = spec.shape === "subdirectory" ? join(repoRoot, "sub") : repoRoot;
  return {
    cwd,
    repoRoot,
    env,
    ...objectFixture(spec, { common, work, side, original, git, env, ledger, head }),
  };
}

function objectFixture(
  spec: Case,
  {
    common,
    work,
    side,
    original,
    git,
    env,
    ledger,
    head,
  }: {
    common: string;
    work: string;
    side: string;
    original: string;
    git: (cwd: string, ...args: string[]) => string;
    env: NodeJS.ProcessEnv;
    ledger: string;
    head: string;
  },
) {
  const objects = join(common, ".git/objects");
  if (spec.config !== undefined) git(work, "config", spec.config, "blob:none");
  if (spec.override !== undefined)
    Object.assign(env, {
      [spec.override]: spec.override === "GIT_OBJECT_DIRECTORY" ? objects : "",
    });
  if (spec.shape === "private-grafts") {
    const info = join(git(work, "rev-parse", "--absolute-git-dir"), "info");
    mkdirSync(info, { recursive: true });
    writeFileSync(join(info, "grafts"), head + "\n");
  }
  if (spec.packCount !== undefined)
    for (let i = 0; i < spec.packCount; i++) writeFileSync(join(objects, "pack", String(i)), "");
  const rows: Record<string, unknown>[] = spec.row ? [{ ...spec.row }] : [];
  if (spec.implementation) rows.push(IMPLEMENTATION);
  if (spec.present)
    rows.push({ event: "implementation", repo: "grove", ref: "#7", [spec.present]: head });
  if (spec.count === 32) rows.push({ ...FOREIGN, head: "1".padStart(40, "0") });
  if (spec.count !== undefined) {
    const template = spec.countRow ?? FOREIGN;
    for (let i = 1; i <= spec.count; i++)
      rows.push({ ...template, head: String(i).padStart(40, "0") });
  }
  if (spec.extraRows !== undefined) rows.push(...spec.extraRows);
  const arriving = git(side, "rev-parse", "HEAD");
  if (spec.mutation === "loose" || spec.mutation === "pack") {
    rows.push({ ...FOREIGN, head: arriving });
  }
  const initial = rows.map((row) => JSON.stringify(row) + "\n").join("");
  writeFileSync(ledger, initial);
  const beforeLock = (attempt: number) => {
    if (attempt !== 0) return;
    if (spec.mutation === "unshallow") git(work, "fetch", "-q", "--unshallow", original, "main");
    if (spec.mutation === "loose") {
      const body = execFileSync("git", ["cat-file", "commit", arriving], { cwd: side, env });
      execFileSync("git", ["hash-object", "-t", "commit", "-w", "--stdin"], {
        cwd: work,
        env,
        input: body,
      });
    }
    if (spec.mutation === "pack")
      execFileSync("git", ["pack-objects", join(objects, "pack", "pack")], {
        cwd: side,
        env,
        input: arriving + "\n",
      });
    if (spec.beforeWrite !== undefined)
      writeFileSync(join(common, ".git", spec.beforeWrite), head + "\n");
  };
  return { ledger, initial, beforeLock, pack: join(objects, "pack") };
}

// The object journal excludes pack directories in the filesystem timestamp race window.
async function stablePack(path: string): Promise<void> {
  const ready = lstatSync(path).ctimeMs + 2001;
  for (let i = 0; i < 25 && Date.now() < ready; i++) await setTimeout(100);
}

async function compare(spec: Case): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "select-ancestors-"));
  try {
    const oracle = fixture(join(root, "python"), spec);
    const native = fixture(join(root, "native"), spec);
    if (spec.mutation) oracle.beforeLock(0);

    const expected = spawnSync("python3", ["-IB", ORCH, "select", ...ARGS], {
      cwd: oracle.cwd,
      env: { ...oracle.env, _AO_HANDED_OFF: "1" },
      encoding: "utf8",
      timeout: 60_000,
    });
    assert.ifError(expected.error);
    assert.equal(expected.status, spec.oracleHold ? 3 : 0, expected.stderr + expected.stdout);
    if (spec.oracleHold) assert.equal(readFileSync(oracle.ledger, "utf8"), oracle.initial);
    if (
      spec.implementation ||
      spec.count !== undefined ||
      spec.present ||
      spec.mutation ||
      spec.row === MISSING
    )
      await stablePack(native.pack);
    resetWrite();
    let reloads = 0;
    const result = runSelect(ARGS, {
      cwd: native.cwd,
      repoRoot: native.repoRoot,
      assetsPath: native.env.AGENT_ORCHESTRATION_ASSETS,
      env: native.env,
      selectHooks: {
        beforeLock: native.beforeLock,
        onReload: () => {
          reloads++;
        },
      },
    });
    if (spec.mutation) assert.equal(reloads, 1);
    const after = readFileSync(native.ledger, "utf8");
    if (spec.defer !== undefined) {
      assert.deepEqual(result, { kind: "defer", reason: spec.defer });
      assert.equal(after, native.initial);
      assert.equal(writeGuard(ARGS), undefined);
      return;
    }
    assert.equal(result.kind, "handled", JSON.stringify(result));
    assert.deepEqual(
      [result.exitCode, mask(result.stdout), result.stderr, mask(after)],
      [
        expected.status,
        mask(expected.stdout),
        expected.stderr,
        mask(readFileSync(oracle.ledger, "utf8")),
      ],
    );
    assert.match(
      result.stdout,
      pythonRegex(
        spec.expectAdvisory === false || spec.row === undefined
          ? "action:"
          : "advisory:.*shadow=unresolved",
      ),
    );
    assert.notEqual(after, native.initial);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const cases: Case[] = [
  { name: "a subdirectory without a history-dependent row", shape: "subdirectory" },
  {
    name: "a subdirectory policy makes a same-number round local to Python",
    shape: "subdirectory",
    row: FOREIGN,
    oracleHold: true,
    defer: "repository name history from a subdirectory needs Python",
  },
  ...(["shallow", "info/grafts"] as const).map((dangling) => ({
    name: `a dangling ${dangling} symlink in a linked worktree's common directory`,
    dangling,
    row: FOREIGN,
    defer: dangling === "shallow" ? "symbolic Git shallow file" : ANCESTRY,
  })),
  { name: "a shallow clone without an ancestor walk", shape: "shallow" },
  {
    name: "a shallow clone requiring an ancestor walk",
    shape: "shallow",
    row: FOREIGN,
    implementation: true,
  },
  { name: "grafts without an ancestor walk", shape: "grafts" },
  { name: "grafts before an ancestor walk", shape: "grafts", row: FOREIGN, defer: ANCESTRY },
  {
    name: "common-directory grafts in a linked worktree",
    shape: "linked-grafts",
    row: FOREIGN,
    defer: ANCESTRY,
  },
  { name: "a partial clone without an ancestor walk", shape: "partial" },
  {
    name: "a promisor remote before an ancestor walk",
    shape: "partial",
    row: FOREIGN,
    defer: "partial or unreadable Git configuration",
  },
  { name: "a declaration confined to another worktree branch", shape: "linked", row: FOREIGN },
  {
    name: "a foreign same-number receipt whose row has no commit fields",
    row: { ...FOREIGN, repo: "forest" },
  },
  {
    name: "that declaration on the selected remote tip",
    shape: "tip",
    row: FOREIGN,
    defer: "other rows name the pull request",
  },
  {
    name: "object presence outside the captured refs",
    row: MISSING,
  },
  {
    name: "grafts created between ranking and the receipt lock",
    row: FOREIGN,
    beforeWrite: "info/grafts",
    defer: ANCESTRY,
  },
  {
    name: "common shallow file created between ranking and the receipt lock",
    row: FOREIGN,
    beforeWrite: "shallow",
  },
  {
    name: "linked shallow clone with a hidden old name",
    shape: "linked-shallow",
    row: FOREIGN,
    implementation: true,
  },
  { name: "full checkout with a foreign implementation", row: FOREIGN, implementation: true },
  { name: "private worktree grafts", shape: "private-grafts", row: FOREIGN, defer: ANCESTRY },
  { name: "shared clone", shape: "shared", row: MISSING, defer: STORE },
  ...["GIT_GRAFT_FILE", "GIT_SHALLOW_FILE"].map((override) => ({
    name: override,
    override,
    row: FOREIGN,
    defer: "GIT_* variables need Python",
  })),
  ...["GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES"].map((override) => ({
    name: override,
    override,
    row: MISSING,
    defer: "GIT_* variables need Python",
  })),
  ...["remote.origin.partialclonefilter", "extensions.partialclone"].map((config) => ({
    name: config,
    config,
    row: FOREIGN,
    defer: "partial or unreadable Git configuration",
  })),
  { name: "32 distinct misses and 64 pack entries", count: 32, packCount: 64, row: FOREIGN },
  { name: "200 distinct misses", count: 200, row: FOREIGN },
  { name: "1024 distinct misses", count: 1024, row: FOREIGN },
  {
    name: "1024 missing handback OIDs",
    count: 1024,
    countRow: HANDBACK,
    row: HANDBACK,
    expectAdvisory: false,
  },
  {
    name: "2 queried missing OIDs and 1024 skipped telemetry rows",
    count: 1024,
    countRow: TELEMETRY,
    extraRows: [
      { ...FOREIGN, head: "a1".padStart(40, "0") },
      { ...FOREIGN, head: "a2".padStart(40, "0") },
    ],
    row: FOREIGN,
  },
  { name: "65 pack entries", packCount: 65, row: MISSING, defer: STORE },
  ...(["base", "head"] as const).map((present) => ({
    name: `present ${present}`,
    present,
    oracleHold: true as const,
    defer: OTHER,
  })),
  {
    name: "unshallow restores a local name",
    shape: "shallow",
    mutation: "unshallow",
    row: FOREIGN,
    oracleHold: true,
    defer: OTHER,
  },
  {
    name: "loose commit arrives",
    shape: "shallow",
    mutation: "loose",
    oracleHold: true,
    defer: OTHER,
  },
  {
    name: "packed commit arrives",
    shape: "shallow",
    mutation: "pack",
    oracleHold: true,
    defer: STORE,
  },
];
for (const spec of cases) await test(spec.name, () => compare(spec));
