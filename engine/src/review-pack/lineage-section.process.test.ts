import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { pythonRegex } from "../parity/regex.ts";
import { openStateStore, recordPrLineage } from "../state-store/entry.ts";

const cli = fileURLToPath(new URL("../cli.ts", import.meta.url));
const scripts = fileURLToPath(
  new URL("../../../skills/agent-orchestration/scripts", import.meta.url),
);
// The pack's probe: a blocked lineage guard is a lineage v3 monolith for the review budget.
const monolithProbe = {
  state: "ordinary",
  round: 0,
  maxRounds: 0,
  verdict: "findings",
  isDelta: false,
  hardBlocking: 0,
  resolvedBlocking: 0,
  newBlocking: 0,
  consecutiveDivergingRounds: 0,
  designGap: false,
  surgicalSlotsRemaining: 0,
  lineageV3Monolith: true,
};
const oracle = String.raw`
import json, sys
sys.path.insert(0, sys.argv[1])
import orch_review_carb as carb
import orch_review_lineage as lineage
repo, base, head, depth, parent, probe = sys.argv[2:8]
metrics = lineage.collect_lineage_metrics(repo, base, head)
guard = lineage.evaluate_lineage_guard(int(depth), metrics["effective_loc"], None if parent == "" else int(parent))
print(json.dumps({"metrics": metrics, "guard": guard, "convergence": carb.evaluate_carb_decision(json.loads(probe))}))
`;

type Metrics = { prodFiles: string[]; allFiles: string[]; prodLoc: number; effectiveLoc: number };
type Section = {
  status: string;
  reason?: string;
  action?: string;
  lineageId?: string;
  depth?: number;
  epoch?: number;
  version?: number;
  round?: number;
  scopeRatchet?: boolean;
  parentPrRef?: string | null;
  metrics?: Metrics;
  guard?: Record<string, unknown>;
  convergence?: Record<string, unknown> | null;
  split?: {
    groups: { prefix: string; files: string[] }[];
    leftOut: { files: number; reason: string }[];
  } | null;
};
type Python = {
  metrics: { prod_files: string[]; all_files: string[]; prod_loc: number; effective_loc: number };
  guard: Record<string, unknown>;
  convergence: Record<string, unknown>;
};

function repository(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "orch-review-pack-lineage-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, "repo");
  mkdirSync(cwd);
  const git = (...args: string[]) => {
    const result = spawnSync(
      "git",
      [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "-c",
        "commit.gpgsign=false",
        "-c",
        "core.hooksPath=/dev/null",
        ...args,
      ],
      { cwd, encoding: "utf8" },
    );
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const write = (path: string, contents: string | Uint8Array) => {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), contents);
  };
  const commit = (message: string) => {
    git("add", "-A");
    git("commit", "--allow-empty", "-m", message);
    return git("rev-parse", "HEAD");
  };
  git("init", "-q");
  return { cwd, git, write, commit, stateDb: join(root, "state.sqlite") };
}

const env = (extra: Record<string, string> = {}) => {
  const { AO_NO_DAEMON: _daemon, AO_ENGINE: _engine, ...rest } = process.env;
  return { ...rest, ...extra };
};

function pack(cwd: string, extra: Record<string, string>, ...args: string[]) {
  // The timeout turns a blocking open (a FIFO --state-db) into a fast failure, not a hung run.
  const result = spawnSync(process.execPath, [cli, "review-pack", ...args], {
    cwd,
    encoding: "utf8",
    env: env(extra),
    timeout: 30_000,
  });
  return { ...result, json: () => JSON.parse(result.stdout) as { lineage?: Section } };
}

function python(cwd: string, base: string, head: string, depth: number, parent?: number): Python {
  const result = spawnSync(
    "python3",
    [
      "-I",
      "-c",
      oracle,
      scripts,
      cwd,
      base,
      head,
      String(depth),
      parent === undefined ? "" : String(parent),
      JSON.stringify(monolithProbe),
    ],
    { cwd, encoding: "utf8", env: env() },
  );
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout) as Python;
}

function assertMetricsParity(section: Section, expected: Python) {
  assert.deepEqual(section.metrics, {
    prodFiles: expected.metrics.prod_files,
    allFiles: expected.metrics.all_files,
    prodLoc: expected.metrics.prod_loc,
    effectiveLoc: expected.metrics.effective_loc,
  });
}

const lines = (count: number, prefix: string) =>
  Array.from({ length: count }, (_, index) => `${prefix}_${index} = ${index}\n`).join("");

void test("review-pack infers read-only lineage and matches the Python lineage and CARB oracles", (t) => {
  const { cwd, write, commit, git, stateDb } = repository(t);
  write("src/old.py", lines(5, "old"));
  write("src/a.py", lines(3, "keep"));
  write("docs/guide.md", "# Guide\n");
  const base = commit("base");
  write("src/engine.py", lines(400, "engine"));
  write("src/engine.ts", lines(250, "engine"));
  write("src/gen/vectors.json", '{"cases": []}\n');
  write("tests/test_engine.py", lines(20, "check"));
  write("docs/guide.md", "# Guide\n\nMore.\n");
  write("README.md", "Read me.\n");
  write("pnpm-lock.yaml", "lockfileVersion: 9\n");
  write("assets/logo.bin", new Uint8Array([0, 1, 2, 0, 255]));
  git("rm", "-q", "src/old.py");
  git("mv", "src/a.py", "src/b.py");
  const head = commit("head");
  const store = openStateStore(stateDb, { nowMs: 10 });
  const prodFiles = [
    "assets/logo.bin",
    "src/a.py",
    "src/b.py",
    "src/engine.py",
    "src/engine.ts",
    "src/gen/vectors.json",
    "src/old.py",
  ];
  const seed = { repo: "owner/repo", lineageId: "owner/repo#1", closedHeadSha: base, nowMs: 20 };
  recordPrLineage(store, {
    ...seed,
    prRef: "1",
    depth: 0,
    prodFiles,
    prodLoc: 700,
    linkedIssues: ["617"],
  });
  recordPrLineage(store, {
    ...seed,
    prRef: "2",
    depth: 1,
    prodFiles,
    prodLoc: 900,
    linkedIssues: ["617"],
    nowMs: 30,
  });
  store.close();
  const args = ["--base", base, "--head", head, "--repo", "owner/repo", "--pr", "3"];
  const result = pack(cwd, {}, ...args, "--state-db", stateDb, "--linked-issue", "617", "--json");
  assert.equal(result.status, 0, result.stderr);
  const section = result.json().lineage;
  assert.ok(section);
  assert.equal(section.status, "inferred", JSON.stringify(section));
  assert.equal(section.lineageId, "owner/repo#1");
  assert.equal(section.depth, 2);
  assert.equal(section.epoch, 0);
  assert.equal(section.parentPrRef, "2");
  assert.deepEqual([section.version, section.round, section.scopeRatchet], [3, 1, true]);
  for (const removed of ["similarity", "sharedIssues", "resetBySimplification"])
    assert.equal(removed in section, false, removed);
  const expected = python(cwd, base, head, 2, 900);
  assertMetricsParity(section, expected);
  assert.equal(section.metrics?.effectiveLoc, 662);
  assert.equal(expected.guard.allow, false);
  assert.deepEqual(section.guard, {
    allow: expected.guard.allow,
    reason: expected.guard.reason,
    depth: expected.guard.depth,
    prodLoc: expected.guard.effective_loc,
    parentProdLoc: expected.guard.parent_loc,
  });
  assert.deepEqual(section.convergence, expected.convergence);
  assert.equal(section.convergence.action, "redesign-required");
  const src = ["src/a.py", "src/b.py", "src/engine.py", "src/engine.ts", "src/gen/vectors.json"];
  assert.deepEqual(section.split, {
    groups: [
      { prefix: "assets", files: ["assets/logo.bin"] },
      { prefix: "src", files: [...src, "src/old.py"] },
    ],
    leftOut: [],
  });

  const text = pack(cwd, {}, ...args, "--state-db", stateDb, "--sieve-only");
  assert.equal(text.status, 0, text.stderr);
  assert.match(
    text.stdout,
    pythonRegex(
      String.raw`^Lineage owner\/repo#1: depth 2, epoch 0, 662 production LOC, 662 effective LOC \(parent 2, 900 LOC\); first round v3 r1 with the Scope Ratchet\.$`,
      "m",
    ),
  );
  assert.match(
    text.stdout,
    pythonRegex(String.raw`^Lineage split required: redesign-required \(Lineage v3 monolith`, "m"),
  );
  assert.match(
    text.stdout,
    pythonRegex(String.raw`^Split group assets: 1 file \(assets/logo\.bin\)$`, "m"),
  );
  assert.match(
    text.stdout,
    pythonRegex(
      String.raw`^Split group src: 6 files \(src/a\.py, src/b\.py, src/engine\.py, src/engine\.ts, src/gen/vectors\.json, src/old\.py\)$`,
      "m",
    ),
  );

  write("docs/guide.md", "# Guide\n\nMore.\n\nEven more.\n");
  write("tests/test_engine.py", lines(22, "check"));
  const docsOnly = commit("docs only");
  const fresh = pack(
    cwd,
    {},
    "--base",
    head,
    "--head",
    docsOnly,
    "--repo",
    "owner/repo",
    "--pr",
    "9",
    "--state-db",
    stateDb,
    "--sieve-only",
    "--json",
  );
  assert.equal(fresh.status, 0, fresh.stderr);
  const unmatched = fresh.json().lineage;
  assert.ok(unmatched);
  assert.equal(unmatched.status, "inferred");
  assert.equal(unmatched.lineageId, "owner/repo#9");
  assert.equal(unmatched.depth, 0);
  assert.equal(unmatched.parentPrRef, null);
  assert.deepEqual(unmatched.guard, { allow: true });
  assert.equal(unmatched.convergence, null);
  assert.equal(unmatched.split, null);
  assert.deepEqual([unmatched.version, unmatched.round, unmatched.scopeRatchet], [1, 1, false]);
  const docsExpected = python(cwd, head, docsOnly, 0);
  assertMetricsParity(unmatched, docsExpected);
  assert.deepEqual(docsExpected.guard, unmatched.guard);
  assert.deepEqual(unmatched.metrics?.prodFiles, []);
  const docsText = pack(
    cwd,
    {},
    "--base",
    head,
    "--head",
    docsOnly,
    "--repo",
    "owner/repo",
    "--pr",
    "9",
    "--state-db",
    stateDb,
    "--sieve-only",
  );
  assert.equal(docsText.status, 0, docsText.stderr);
  assert.match(
    docsText.stdout,
    pythonRegex(
      String.raw`^Lineage owner\/repo#9: depth 0, epoch 0, 0 production LOC, 4 effective LOC; first round v1 r1\.$`,
      "m",
    ),
  );
});

void test("review-pack lineage ignores diff.relative and measures base...head from the merge base", (t) => {
  const { cwd, git, write, commit, stateDb } = repository(t);
  write("src/engine.py", lines(3, "engine"));
  write("docs/guide.md", "# Guide\n");
  const fork = commit("fork");
  write("src/engine.py", lines(5, "engine"));
  write("docs/guide.md", "# Guide\n\nMore.\n");
  const head = commit("pull request");
  git("checkout", "-q", "-b", "moved", fork);
  write("src/other.ts", lines(7, "other"));
  const moved = commit("base moved");
  git("config", "diff.relative", "true");
  openStateStore(stateDb, { nowMs: 1 }).close();
  const flags = [
    "--repo",
    "owner/repo",
    "--pr",
    "5",
    "--state-db",
    stateDb,
    "--sieve-only",
    "--json",
  ];
  const nested = pack(join(cwd, "docs"), {}, "--base", moved, "--head", head, ...flags);
  assert.equal(nested.status, 0, nested.stderr);
  const section = nested.json().lineage;
  assert.ok(section);
  assert.equal(section.status, "inferred", JSON.stringify(section));
  assert.deepEqual(section.metrics?.prodFiles, ["src/engine.py"]);
  assert.deepEqual(section.metrics.allFiles, ["docs/guide.md", "src/engine.py"]);
  const mergeBase = git("merge-base", moved, head);
  assert.equal(mergeBase, fork);
  assertMetricsParity(section, python(cwd, mergeBase, head, 0));
  assert.notDeepEqual(python(cwd, moved, head, 0).metrics.prod_files, section.metrics.prodFiles);
});

void test("review-pack lineage counts ignore Git settings that change numstat output", (t) => {
  const { cwd, git, write, commit, stateDb } = repository(t);
  const nested = (...args: string[]) => git("-C", "lib/sub", ...args);
  mkdirSync(join(cwd, "lib", "sub"), { recursive: true });
  nested("init", "-q");
  nested("commit", "-q", "--allow-empty", "-m", "one");
  // Myers counts 4 added and 6 deleted lines here; histogram counts 8 and 10.
  write("src/list.py", "c\nb\na\nb\nc\na\na\na\nb\nx\nx\nc\n");
  const base = commit("base");
  nested("commit", "-q", "--allow-empty", "-m", "two");
  write("src/list.py", "x\nc\nc\nb\nb\nb\na\nc\nx\nc\n");
  const head = commit("bump the submodule");
  openStateStore(stateDb, { nowMs: 1 }).close();
  const expected = python(cwd, base, head, 0);
  assert.deepEqual(expected.metrics.prod_files, ["lib/sub", "src/list.py"]);
  assert.equal(expected.metrics.prod_loc, 12);
  const settings: (readonly [string, string][])[] = [
    [["diff.ignoreSubmodules", "all"]],
    [["diff.algorithm", "histogram"]],
    [["core.bigFileThreshold", "1"]],
    [
      ["color.ui", "always"],
      ["core.quotePath", "true"],
      ["diff.context", "0"],
      ["diff.external", "false"],
      ["diff.indentHeuristic", "false"],
      ["diff.mnemonicPrefix", "true"],
      ["diff.noprefix", "true"],
    ],
  ];
  const flags = ["--base", base, "--head", head, "--repo", "owner/repo", "--pr", "6"];
  for (const group of settings) {
    for (const [key, value] of group) git("config", key, value);
    const label = JSON.stringify(group);
    const result = pack(cwd, {}, ...flags, "--state-db", stateDb, "--sieve-only", "--json");
    assert.equal(result.status, 0, `${label}: ${result.stderr}`);
    const section = result.json().lineage;
    assert.ok(section, label);
    assert.equal(section.status, "inferred", `${label}: ${JSON.stringify(section)}`);
    assertMetricsParity(section, expected);
    for (const [key] of group) git("config", "--unset", key);
  }
});

void test("review-pack lineage refuses non-UTF-8 paths instead of merging their identities", (t) => {
  const { cwd, write, commit, stateDb } = repository(t);
  const base = commit("base");
  write("src/keep.ts", "export const keep = 1;\n");
  for (const byte of [0xff, 0xfe])
    writeFileSync(
      Buffer.concat([Buffer.from(join(cwd, "src", "a")), Buffer.from([byte]), Buffer.from(".ts")]),
      "export const value = 1;\n",
    );
  const head = commit("non-UTF-8 names");
  openStateStore(stateDb, { nowMs: 1 }).close();
  const result = pack(
    cwd,
    {},
    "--base",
    base,
    "--head",
    head,
    "--repo",
    "owner/repo",
    "--pr",
    "6",
    "--state-db",
    stateDb,
    "--sieve-only",
    "--json",
  );
  assert.equal(result.status, 0, result.stderr);
  const section = result.json().lineage;
  assert.ok(section);
  assert.equal(section.status, "unavailable", JSON.stringify(section));
  assert.match(section.reason ?? "", pythonRegex(String.raw`non-utf8 path`));
  assert.match(section.action ?? "", pythonRegex(String.raw`UTF-8`));
});

void test(
  "review-pack lineage fails open with a visible reason and an unchanged exit code",
  { timeout: 90000 },
  (t) => {
    const { cwd, write, commit, stateDb } = repository(t);
    const base = commit("base");
    write("src/example.ts", "debugger;\n");
    const head = commit("head");
    openStateStore(stateDb, { nowMs: 1 }).close();
    const args = [
      "--base",
      base,
      "--head",
      head,
      "--repo",
      "owner/repo",
      "--pr",
      "4",
      "--sieve-only",
      "--json",
    ];
    // Fail the child on any attempt to read the snapshot, even if the CLI catches the error.
    const guard = join(cwd, "no-open.mjs");
    writeFileSync(
      guard,
      `import fs from "node:fs";
    import {syncBuiltinESMExports} from "node:module";
    const open=fs.openSync;
    fs.openSync=(path,...args)=>{
      if (path === ${JSON.stringify(stateDb)}) process.exit(79);
      return open(path,...args);
    };
    syncBuiltinESMExports();`,
    );
    const noOpen = { NODE_OPTIONS: "--import=" + JSON.stringify(guard) };
    const cases: [Record<string, string>, string[], RegExp, RegExp][] = [
      [
        { AO_NO_DAEMON: "1" },
        ["--state-db", stateDb],
        pythonRegex(String.raw`AO_NO_DAEMON=1`),
        pythonRegex(String.raw`unset AO_NO_DAEMON`),
      ],
      [
        { ...noOpen, AO_ENGINE: "python" },
        ["--state-db", stateDb],
        pythonRegex(String.raw`AO_ENGINE=python`),
        pythonRegex(String.raw`unset AO_ENGINE`),
      ],
      [
        { HOME: "" },
        [],
        pythonRegex(String.raw`no state store`),
        pythonRegex(String.raw`pass --state-db PATH`),
      ],
      [
        { ...noOpen, AO_LINEAGE: "off" },
        ["--state-db", stateDb],
        pythonRegex(String.raw`disabled`),
        pythonRegex(String.raw`unset AO_LINEAGE`),
      ],
      [
        { AO_LINEAGE: "0" },
        ["--state-db", stateDb],
        pythonRegex(String.raw`disabled`),
        pythonRegex(String.raw`unset AO_LINEAGE`),
      ],
      [
        { AO_DAEMON_STATE_STORE: "off" },
        ["--state-db", stateDb],
        pythonRegex(String.raw`disabled`),
        pythonRegex(String.raw`unset AO_LINEAGE`),
      ],
      [
        { AO_DAEMON_STATE_STORE: "" },
        ["--state-db", stateDb],
        pythonRegex(String.raw`disabled`),
        pythonRegex(String.raw`unset AO_LINEAGE`),
      ],
      [
        {},
        ["--state-db", join(cwd, "missing.sqlite")],
        pythonRegex(String.raw`state store unreadable`),
        pythonRegex(String.raw`--state-db PATH`),
      ],
      [
        {},
        ["--state-db", join(cwd, "src")],
        pythonRegex(String.raw`state-db is not a regular file`),
        pythonRegex(String.raw`--state-db`),
      ],
    ];
    for (const [extra, flags, reason, action] of cases) {
      const result = pack(cwd, extra, ...args, ...flags);
      const label = `${JSON.stringify(extra)} ${flags.join(" ")}`;
      assert.equal(result.status, 1, `${label}: ${result.stderr}`);
      const json = result.json() as { pass: boolean; lineage?: Section };
      assert.equal(json.pass, false, label);
      assert.equal(json.lineage?.status, "unavailable", label);
      assert.match(json.lineage.reason ?? "", reason, label);
      assert.match(json.lineage.action ?? "", action, label);
    }
    const ok = pack(cwd, {}, ...args, "--state-db", stateDb);
    assert.equal(ok.status, 1, ok.stderr);
    assert.equal(ok.json().lineage?.status, "inferred");
  },
);
