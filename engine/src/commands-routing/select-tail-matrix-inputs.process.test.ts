// Additional end-to-end §6.1 differential matrix cells for E3-select:
// F1 (branches/tags), F2 (effective git config), F3 (discovery cache & @file without --available),
// and F5 (linked_issues, parent_row_id/amendment_of, resolves, 64-char ref, empty target_repos, malformed prior).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { tryLoadAssetsMap } from "../host/discovery-guard.ts";
import { buildDiscoveryCache, discoveryCachePath, writeDiscoveryCache } from "../host/discovery.ts";
import { pythonRegex } from "../parity/regex.ts";
import { runSelect, type RoutingEnv, type RoutingResult } from "./entry.ts";

const BASE_ASSETS =
  "version: 1\nproviders:\n  - id: claude\n    status: ok\n  - id: codex\n    status: ok\n";
const NO_AVAIL =
  "--role reviewer --implementer claude-opus-5-5 --complexity standard --risk low".split(" ");
const REVIEW_ARGS = [...NO_AVAIL, "--available", "claude:claude-opus-5-5,codex:gpt-6-2-sol"];
const PULL = "github.com/acme/orchard#7";
const TS = pythonRegex('"ts":"[^"]*"', "g");
const KEY = pythonRegex('"idempotency_key":"[0-9a-f]{32}"', "g");
const IDS = pythonRegex("[0-9a-f]{32}", "g");
const masked = (text: string): string =>
  text.replaceAll(TS, '"ts":""').replaceAll(KEY, '"idempotency_key":""').replaceAll(IDS, "ID");
const jsonLine = (row: Record<string, unknown>): string => `${JSON.stringify(row)}\n`;
const appendRows =
  (...rows: Record<string, unknown>[]) =>
  (box: Box) => {
    for (const row of rows) appendFileSync(box.ledger, jsonLine(row));
  };
const provenRound = (
  at: number,
  num = 7,
  runId = `run-${at}0`,
  extra: Record<string, unknown> = {},
): Record<string, unknown> => ({
  event: "review-round",
  ts: `2026-03-01T1${at}:00:00+00:00`,
  repo: "orchard",
  ref: `github.com/acme/orchard#${num}`,
  run_id: runId,
  ref_identity: {
    version: 1,
    authority: "github.com",
    repo_path: "acme/orchard",
    kind: "pr",
    item_id: String(num),
    proof: { fetch: "github.com/acme/orchard" },
  },
  round: at + 1,
  outcome: "findings",
  ...extra,
});

type Box = {
  root: string;
  home: string;
  work: string;
  ledger: string;
  cachePath: string;
  offersFile: string;
  env: RoutingEnv;
};
type Setup = {
  assets?: string;
  rows?: readonly Record<string, unknown>[];
  rawLedger?: string;
  archive?: string;
  noOrigin?: boolean;
  noPolicy?: boolean;
  initialCommit?: boolean;
  gitConfigExtra?: string;
  includeFile?: string;
  discovery?: readonly string[];
  offersContent?: string;
  symlinkHeads?: boolean;
  worktree?: boolean;
  extraBranch?: string;
};

const makeEnv = (home: string, withHarness: boolean): Record<string, string | undefined> => ({
  PATH: process.env.PATH,
  HOME: home,
  XDG_STATE_HOME: join(home, "state"),
  XDG_CACHE_HOME: join(home, "cache"),
  AGENT_ORCHESTRATION_ASSETS: join(home, "assets.yaml"),
  LANG: "C.UTF-8",
  PYTHONDONTWRITEBYTECODE: "1",
  TZ: process.env.TZ,
  AO_HOST_ID: "test-host",
  GIT_CONFIG_NOSYSTEM: "1",
  ...(withHarness ? { T3CODE_THREAD_ID: "thread-matrix-1" } : {}),
});

function writeCache(
  cachePath: string,
  env: Record<string, string | undefined>,
  cwd: string,
  assetsPath: string,
  pairs: readonly string[],
): void {
  const byP = new Map<string, string[]>();
  for (const pair of pairs) {
    const cut = pair.indexOf(":");
    const [p, m] = [pair.slice(0, cut), pair.slice(cut + 1)];
    byP.set(p, [...(byP.get(p) ?? []), m]);
  }
  const cache = buildDiscoveryCache({
    harness: "t3",
    source: "file",
    assets: tryLoadAssetsMap(env, cwd, assetsPath),
    providers: [...byP].map(([id, models]) => ({ id, can_run_child: true, models })),
  });
  writeDiscoveryCache(cachePath, cache);
}

function gitRun(cwd: string, env: Record<string, string | undefined>, ...args: string[]): string {
  const res = spawnSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args],
    { cwd, env, encoding: "utf8" },
  );
  assert.equal(res.status, 0, `git ${args.join(" ")} failed: ${res.stderr}`);
  return res.stdout.trim();
}

function createPolicyCommit(box: Box, repoName: string): string {
  const blob = spawnSync("git", ["hash-object", "-w", "--stdin"], {
    cwd: box.work,
    env: box.env.env,
    input: `## Orchestration\n\n- Repo-name: ${repoName}\n`,
    encoding: "utf8",
  });
  assert.equal(blob.status, 0);
  const tree = spawnSync("git", ["mktree"], {
    cwd: box.work,
    env: box.env.env,
    input: `100644 blob ${blob.stdout.trim()}\tAGENTS.md\n`,
    encoding: "utf8",
  });
  assert.equal(tree.status, 0);
  return gitRun(box.work, box.env.env, "commit-tree", tree.stdout.trim(), "-m", "policy");
}

function createBox(setup: Setup = {}): Box {
  const root = mkdtempSync(join(tmpdir(), "select-tail-in-"));
  const [home, work] = [join(root, "home"), join(root, "work")];
  mkdirSync(join(home, "plans"), { recursive: true });
  mkdirSync(work, { recursive: true });
  const assetsPath = join(home, "assets.yaml");
  writeFileSync(assetsPath, setup.assets ?? BASE_ASSETS);
  const ledger = join(home, "ledger.jsonl");
  writeFileSync(ledger, setup.rawLedger ?? (setup.rows ?? []).map(jsonLine).join(""));
  if (setup.archive !== undefined)
    writeFileSync(`${ledger}.archive-0000000000000001`, setup.archive);
  const env = makeEnv(home, setup.discovery !== undefined);
  gitRun(work, env, "init", "-q");
  if (setup.noOrigin !== true)
    gitRun(work, env, "remote", "add", "origin", "https://github.com/acme/orchard.git");
  if (setup.noPolicy !== true)
    writeFileSync(join(work, "AGENTS.md"), "## Orchestration\n\n- Repo-name: orchard\n");
  if (setup.initialCommit === true) {
    gitRun(work, env, "add", "AGENTS.md");
    gitRun(work, env, "commit", "-q", "-m", "init");
  }
  if (setup.extraBranch !== undefined) gitRun(work, env, "branch", setup.extraBranch);
  if (setup.symlinkHeads === true) {
    const ext = join(root, "ext-heads");
    cpSync(join(work, ".git", "refs", "heads"), ext, { recursive: true });
    mkdirSync(join(ext, "sub"), { recursive: true });
    rmSync(join(work, ".git", "refs", "heads"), { recursive: true, force: true });
    symlinkSync(ext, join(work, ".git", "refs", "heads"));
  }
  let checkout = work;
  if (setup.worktree === true) {
    checkout = join(root, "wt");
    gitRun(work, env, "worktree", "add", "-q", "-b", "wt-branch", checkout);
  }
  if (setup.includeFile !== undefined)
    writeFileSync(join(work, ".git", "extra.cfg"), setup.includeFile);
  if (setup.gitConfigExtra !== undefined)
    appendFileSync(join(work, ".git", "config"), setup.gitConfigExtra);
  const cachePath = discoveryCachePath({ harness: "t3", env, cwd: checkout });
  if (setup.discovery !== undefined)
    writeCache(cachePath, env, checkout, assetsPath, setup.discovery);
  const offersFile = join(home, "offers.txt");
  if (setup.offersContent !== undefined) writeFileSync(offersFile, setup.offersContent);
  return {
    root,
    home,
    work: checkout,
    ledger,
    cachePath,
    offersFile,
    env: { cwd: checkout, assetsPath, repoRoot: checkout, env },
  };
}

function cloneBox(box: Box, setup: Setup = {}): Box {
  const root = `${box.root}-fresh`;
  cpSync(box.root, root, { recursive: true, verbatimSymlinks: false });
  const [home, work] = [join(root, "home"), join(root, setup.worktree === true ? "wt" : "work")];
  if (setup.worktree === true) {
    const dot = readFileSync(join(work, ".git"), "utf8").replaceAll(box.root, root);
    writeFileSync(join(work, ".git"), dot);
  }
  if (setup.symlinkHeads === true) {
    const heads = join(root, "work", ".git", "refs", "heads");
    rmSync(heads, { recursive: true, force: true });
    symlinkSync(join(root, "ext-heads"), heads);
  }
  const env = makeEnv(home, setup.discovery !== undefined);
  return {
    root,
    home,
    work,
    ledger: join(home, "ledger.jsonl"),
    cachePath: discoveryCachePath({ harness: "t3", env, cwd: work }),
    offersFile: join(home, "offers.txt"),
    env: { cwd: work, assetsPath: join(home, "assets.yaml"), repoRoot: work, env },
  };
}

const normalize = (res: RoutingResult): RoutingResult =>
  res.kind === "defer" ? { kind: "defer", reason: "" } : { ...res, stdout: masked(res.stdout) };

type Cell = {
  name: string;
  ref: string;
  setup?: Setup;
  argv?: (box: Box) => string[];
  mutate: (box: Box) => void;
  expectReloads: 0 | 1;
  admission?: boolean;
  deferOnReload?: boolean;
};
const cell = (
  name: string,
  ref: string,
  expectReloads: 0 | 1,
  mutate: (box: Box) => void,
  extra?: {
    admission?: boolean;
    deferOnReload?: boolean;
    setup?: Setup;
    argv?: (box: Box) => string[];
  },
): Cell => ({ name, ref, expectReloads, mutate, ...extra });

const FOREIGN_GROVE = {
  event: "review-round",
  ts: "2026-03-01T10:00:00+00:00",
  repo: "grove",
  ref: "#7",
  round: 1,
  result: "clean",
};
const REWRITE = '[url "https://github.com/other/"]\n\tinsteadOf = https://github.com/acme/\n';
const noAvail = () => [...NO_AVAIL, "--ref", "#101", "--run-id", "auto"];
const discSetup = { discovery: ["claude:claude-opus-5-5", "codex:gpt-6-2-sol"] };

const makeAltGit = (b: Box, name: string): string => {
  const alt = join(b.root, name);
  mkdirSync(alt, { recursive: true });
  gitRun(alt, b.env.env, "init", "-q");
  gitRun(alt, b.env.env, "remote", "add", "origin", "https://github.com/other/orchard.git");
  return join(alt, ".git");
};

const MATRIX: readonly Cell[] = [
  cell(
    "F1: unrelated local branch does not affect refs mode",
    PULL,
    0,
    (b) =>
      void gitRun(
        b.work,
        b.env.env,
        "update-ref",
        "refs/heads/old-history",
        createPolicyCommit(b, "grove"),
      ),
    { admission: true, setup: { initialCommit: true } },
  ),
  cell(
    "F1: unrelated tag does not affect refs mode",
    PULL,
    0,
    (b) =>
      void gitRun(
        b.work,
        b.env.env,
        "update-ref",
        "refs/tags/v0-grove",
        createPolicyCommit(b, "grove"),
      ),
    { admission: true, setup: { initialCommit: true } },
  ),
  cell(
    "D3: symlinked refs/heads defers before admission",
    PULL,
    0,
    (b) =>
      void gitRun(
        b.work,
        b.env.env,
        "update-ref",
        "refs/heads/sub/old-history",
        createPolicyCommit(b, "grove"),
      ),
    { admission: false, setup: { initialCommit: true, symlinkHeads: true } },
  ),
  cell(
    "R3: a foreign same-number round reloads after concurrent HEAD movement",
    PULL,
    1,
    (b) => void gitRun(b.work, b.env.env, "update-ref", "HEAD", createPolicyCommit(b, "grove")),
    { setup: { rows: [FOREIGN_GROVE], initialCommit: true } },
  ),
  cell(
    "D3: worktree .git file retargeted concurrently invalidates",
    PULL,
    1,
    (b) => writeFileSync(join(b.work, ".git"), `gitdir: ${makeAltGit(b, "alt-repo")}\n`),
    { setup: { initialCommit: true, worktree: true } },
  ),
  cell(
    "D3: worktree commondir retargeted concurrently invalidates",
    PULL,
    1,
    (b) => {
      const gitDir = readFileSync(join(b.work, ".git"), "utf8").trim().slice(7).trim();
      writeFileSync(join(gitDir, "commondir"), `${makeAltGit(b, "alt-common")}\n`);
    },
    { setup: { initialCommit: true, worktree: true } },
  ),
  cell(
    "D4: deleting an unrelated loose branch needs no reload",
    PULL,
    0,
    (b) => void gitRun(b.work, b.env.env, "update-ref", "-d", "refs/heads/temp-branch"),
    { admission: true, setup: { initialCommit: true, extraBranch: "temp-branch" } },
  ),
  cell("F2: global ~/.gitconfig created concurrently rewrites remote URL", PULL, 1, (b) =>
    writeFileSync(join(b.home, ".gitconfig"), REWRITE),
  ),
  cell(
    "F2: included git config defers before admission",
    PULL,
    0,
    (b) => appendFileSync(join(b.work, ".git", "extra.cfg"), REWRITE),
    {
      admission: false,
      setup: { includeFile: "[x]\n\ty = 1\n", gitConfigExtra: "[include]\n\tpath = extra.cfg\n" },
    },
  ),
  cell(
    "F2: main-checkout .git/config.worktree created concurrently rewrites remote URL",
    PULL,
    1,
    (b) => writeFileSync(join(b.work, ".git", "config.worktree"), REWRITE),
    {
      setup: {
        gitConfigExtra:
          "[core]\n\trepositoryformatversion = 1\n[extensions]\n\tworktreeConfig = true\n",
      },
    },
  ),
  cell(
    "F3: no --available, discovery cache updated to drop codex",
    "#101",
    1,
    (b) => writeCache(b.cachePath, b.env.env, b.work, b.env.assetsPath, ["claude:claude-opus-5-5"]),
    { setup: discSetup, argv: noAvail },
  ),
  cell(
    "F3: no --available, discovery cache deleted defers to capture on retry",
    "#101",
    1,
    (b) => unlinkSync(b.cachePath),
    { deferOnReload: true, setup: discSetup, argv: noAvail },
  ),
  cell(
    "F3: no --available, assets.yaml harness allowlist drops codex on re-admission",
    "#101",
    1,
    (b) =>
      writeFileSync(
        join(b.home, "assets.yaml"),
        `${BASE_ASSETS}harnesses:\n  t3:\n    providers:\n      claude: {}\n`,
      ),
    { setup: discSetup, argv: noAvail },
  ),
  cell(
    "F3: --available @file edited concurrently drops codex",
    "#101",
    1,
    (b) => writeFileSync(b.offersFile, "claude:claude-opus-5-5\n"),
    {
      setup: { offersContent: "claude:claude-opus-5-5,codex:gpt-6-2-sol\n" },
      argv: (b) => [
        ...NO_AVAIL,
        "--available",
        `@${b.offersFile}`,
        "--ref",
        "#101",
        "--run-id",
        "auto",
      ],
    },
  ),
  cell(
    "F5: review-cap on a linked_issues item invalidates",
    PULL,
    1,
    appendRows({ event: "review-cap", repo: "orchard", ref: "github.com/acme/orchard#77" }),
    {
      setup: {
        rows: [provenRound(0, 7, "r-link-0", { linked_issues: ["github.com/acme/orchard#77"] })],
      },
    },
  ),
  cell(
    "F5: parent_row_id on foreign row invalidates",
    "#101",
    1,
    appendRows({
      event: "review-round",
      repo: "other-repo",
      ref: "#999",
      parent_row_id: "digest-1",
    }),
  ),
  cell(
    "F5: amendment_of on foreign row invalidates",
    "#101",
    1,
    appendRows({
      event: "review-round",
      repo: "other-repo",
      ref: "#999",
      amendment_of: "digest-2",
    }),
  ),
  cell(
    "F5: resolves matching observed round run_id on foreign row invalidates",
    PULL,
    1,
    appendRows({
      event: "review-round",
      repo: "other-repo",
      ref: "#999",
      resolves: ["observed-run-7"],
    }),
    { setup: { rows: [provenRound(0, 7, "observed-run-7")] } },
  ),
  cell(
    "F5: 64-char ref defers consistently with fresh read",
    "a".repeat(64),
    0,
    appendRows({ event: "review-round", repo: "other-repo", ref: `${"a".repeat(64)}z` }),
  ),
  cell(
    "F5: empty target_repos defers consistently",
    "#101",
    0,
    appendRows({ event: "review-round", repo: "other-repo", ref: "#999" }),
    { setup: { noOrigin: true, noPolicy: true } },
  ),
  cell(
    "F5: malformed prior active snapshot defers consistently",
    "#101",
    0,
    appendRows({ event: "usage", n: 1 }),
    { setup: { rawLedger: '{"event":"usage", broken\n' } },
  ),
  cell(
    "F5: malformed prior archive snapshot defers consistently",
    "#101",
    0,
    appendRows({ event: "usage", n: 1 }),
    { setup: { archive: '{"event":"usage", broken\n' } },
  ),
];

for (const entry of MATRIX) {
  await test(`§6.1 inputs matrix: ${entry.name}`, () => {
    const fastBox = createBox(entry.setup);
    const freshBox = cloneBox(fastBox, entry.setup);
    try {
      const argvOf = (b: Box) =>
        entry.argv?.(b) ?? [...REVIEW_ARGS, "--ref", entry.ref, "--run-id", "auto"];
      const state = { reloads: 0, mutated: false };
      const fastEnv: RoutingEnv = {
        ...fastBox.env,
        selectHooks: {
          beforeLock: (attempt) => {
            if (attempt === 0) {
              entry.mutate(fastBox);
              state.mutated = true;
            }
          },
          onReload: () => {
            state.reloads += 1;
          },
        },
      };
      const fast = normalize(runSelect(argvOf(fastBox), fastEnv));
      if (entry.admission === false) {
        assert.equal(state.mutated, false);
        assert.equal(fast.kind, "defer");
      }
      if (entry.expectReloads === 1 || entry.admission === true)
        assert.equal(state.mutated, true, `cell never reached beforeLock: ${entry.name}`);
      if (!state.mutated) entry.mutate(fastBox);
      entry.mutate(freshBox);
      const fresh = normalize(runSelect(argvOf(freshBox), freshBox.env));

      assert.equal(state.reloads, entry.expectReloads, `reload_count mismatch for ${entry.name}`);
      if (entry.deferOnReload === true)
        assert.equal(fast.kind, "defer", `expected defer on reload for ${entry.name}`);
      else assert.deepEqual(fast, fresh, `fast(S0->S1) diverged from fresh(S1) for ${entry.name}`);
      assert.equal(
        masked(readFileSync(fastBox.ledger, "utf8")),
        masked(readFileSync(freshBox.ledger, "utf8")),
        `ledger state diverged for ${entry.name}`,
      );
    } finally {
      rmSync(fastBox.root, { recursive: true, force: true });
      rmSync(freshBox.root, { recursive: true, force: true });
    }
  });
}
