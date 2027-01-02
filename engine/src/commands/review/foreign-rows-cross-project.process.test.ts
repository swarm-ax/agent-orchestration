// Differential tests for cross-project PR & unverified foreign-row admission against orch.py.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { after, test } from "node:test";

import { checkoutGit } from "../../review-pack/hermetic-git.ts";
import { ALIAS_CANON, COMMIT_ENV, NOW, pinUuid, runPython } from "./cra5a-fixtures.process.test.ts";
import { declaredNames, disjointFrom } from "./foreign-rows.ts";
import { runReviewRoundCommand } from "./review-round-cli.ts";
import { LockMeter } from "./reviews-lock.ts";

type Row = Record<string, unknown>;
const TEMP = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "ao-xproj-pr-")));
after(() => rmSync(TEMP, { recursive: true, force: true }));

const BASE_ENV: Record<string, string> = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  LC_ALL: "C.UTF-8",
};
const [OTHER_BASE, OTHER_HEAD, THIRD_BASE, THIRD_HEAD] = [
  "1".repeat(40),
  "2".repeat(40),
  "3".repeat(40),
  "4".repeat(40),
];
const TS = "2026-12-25T09:00:00+00:00";
const NOTE = "lineage: v1 r1 without cross-PR lineage (AO_NO_DAEMON=1 turns lineage off)\n";

let seq = 0;
function makeCheckout(opts: {
  name?: string;
  remote: string;
  pastNames?: readonly string[];
  noPolicyName?: boolean;
}) {
  const cwd = join(TEMP, `repo-${seq++}`);
  mkdirSync(cwd, { recursive: true });
  const git = (...args: string[]) => {
    const res = spawnSync("git", args, { cwd, env: COMMIT_ENV, encoding: "utf8" });
    assert.equal(res.status, 0, res.stderr);
    return res.stdout.trim();
  };
  git("init", "-b", "main");
  git("remote", "add", "origin", opts.remote);
  for (const past of opts.pastNames ?? []) {
    writeFileSync(join(cwd, "AGENTS.md"), `## Orchestration\n- Repo-name: ${past}\n`);
    git("add", "AGENTS.md");
    git("commit", "-m", `declare ${past}`);
  }
  const policy =
    opts.noPolicyName === true
      ? "## Orchestration\n"
      : `## Orchestration\n- Repo-name: ${opts.name ?? "widget"}\n`;
  writeFileSync(join(cwd, "AGENTS.md"), policy);
  writeFileSync(join(cwd, "file.txt"), "base\n");
  git("add", ".");
  git("commit", "-m", "base");
  const base = git("rev-parse", "HEAD");
  writeFileSync(join(cwd, "file.txt"), "head\n");
  git("add", ".");
  git("commit", "-m", "head");
  const head = git("rev-parse", "HEAD");
  git("update-ref", "refs/remotes/origin/main", base);
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  return { cwd, base, head };
}

function makeShallow(source: string, remote: string) {
  const cwd = join(TEMP, `shallow-${seq++}`);
  const cl = spawnSync("git", ["clone", "--depth", "1", `file://${source}`, cwd], {
    env: COMMIT_ENV,
    encoding: "utf8",
  });
  assert.equal(cl.status, 0, cl.stderr);
  const set = spawnSync("git", ["remote", "set-url", "origin", remote], {
    cwd,
    env: COMMIT_ENV,
    encoding: "utf8",
  });
  assert.equal(set.status, 0, set.stderr);
  return cwd;
}

function makeSandbox(assetsText: string, rows: readonly Row[]) {
  const dir = join(TEMP, `sb-${seq++}`);
  const home = join(dir, "home");
  const cfg = join(home, ".config/agent-orchestration");
  const [codexHome, claudeDir] = [join(home, ".codex"), join(home, ".claude")];
  for (const p of [cfg, codexHome, claudeDir]) mkdirSync(p, { recursive: true });
  const [assets, pyLedger, tsLedger] = ["assets.yaml", "py.jsonl", "ts.jsonl"].map((f) =>
    join(cfg, f),
  ) as [string, string, string];
  const content = rows.map((r) => JSON.stringify(r) + "\n").join("");
  writeFileSync(assets, assetsText);
  writeFileSync(pyLedger, content);
  writeFileSync(tsLedger, content);
  const env: Record<string, string> = {
    ...BASE_ENV,
    HOME: home,
    CODEX_HOME: codexHome,
    CLAUDE_CONFIG_DIR: claudeDir,
    XDG_STATE_HOME: join(home, "state"),
    AGENT_ORCHESTRATION_ASSETS: assets,
    AO_HOST_ID: "host-xproj",
    AO_LEDGER_INDEX: "0",
    AO_NO_DAEMON: "1",
    PYTHONDONTWRITEBYTECODE: "1",
  };
  return { home, assets, pyLedger, tsLedger, content, env };
}

const prId = (repoPath: string, item: string, route?: string): Row => ({
  version: 1,
  kind: "pr",
  authority: "github.com",
  repo_path: repoPath,
  item_id: item,
  proof:
    route !== undefined
      ? { fetch: `github.com/${repoPath}`, route }
      : { fetch: `github.com/${repoPath}` },
});
const adapterPrId = (repoPath: string, item: string): Row => ({
  version: 1,
  kind: "pr",
  authority: "github.com",
  repo_path: repoPath,
  item_id: item,
  proof: { adapter: "github", target: `github.com/${repoPath}#${item}` },
});
const unverifiedId = (item: string, itemKind = "unknown", claim = ""): Row => ({
  version: 1,
  kind: "unverified",
  item_kind: itemKind,
  item_id: item,
  claim,
});
const prRow = (event: string, repo: string, ref: string, id: Row, extra: Row = {}): Row => ({
  event,
  repo,
  ref,
  ref_identity: id,
  base: OTHER_BASE,
  head: OTHER_HEAD,
  ts: TS,
  ...extra,
});
const normRows = (path: string): Row[] =>
  readFileSync(path, "utf8")
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => {
      const { idempotency_key: _k, ...rest } = JSON.parse(l) as Row;
      return rest;
    });
const argvFor = (
  dir: string,
  ref: string,
  mode: readonly string[],
  assets: string,
  ledger: string,
) => [
  "--ref",
  ref,
  ...mode,
  "--repo-dir",
  dir,
  "--assets",
  assets,
  "--ledger",
  ledger,
  "--now",
  NOW,
];

const appOne = makeCheckout({ name: "app-one", remote: "https://github.com/org-a/app-one.git" });
const appTwo = makeCheckout({ name: "app-two", remote: "https://github.com/org-b/app-two.git" });
const renamedOne = makeCheckout({
  name: "app-one",
  remote: "https://github.com/org-a/app-one.git",
  pastNames: ["app-two"],
});
const shallowDir = makeShallow(appOne.cwd, "https://github.com/org-a/app-one.git");
const unnamedOne = makeCheckout({
  remote: "https://github.com/org-a/app-one.git",
  noPolicyName: true,
});
const catalogPath = join(TEMP, "catalog.yaml");
writeFileSync(catalogPath, "models:\n  - {id: impl-x, family: f1}\n  - {id: rev-y, family: f2}\n");

function runParity(
  dir: string,
  ref: string,
  modeArgs: readonly string[],
  rows: readonly Row[],
  opts: { assets?: string; expectedRc: number; lineage?: boolean; holdRef?: string | undefined },
) {
  const sb = makeSandbox(opts.assets ?? "", rows);
  const py = runPython(dir, argvFor(dir, ref, modeArgs, sb.assets, sb.pyLedger), sb.env);
  assert.equal(py.rc, opts.expectedRc, py.stdout + py.stderr);
  const beforeFiles = readdirSync(dirname(sb.tsLedger));
  const tsArgv = argvFor(dir, ref, modeArgs, sb.assets, sb.tsLedger);
  const ts = runReviewRoundCommand(tsArgv, {
    cwd: dir,
    home: sb.home,
    env: { ...sb.env, AO_ALLOW_PYTHON: "0" },
  });
  assert.equal(ts.status, "handled", JSON.stringify({ ts, py }));
  const hold = opts.holdRef;
  if (hold !== undefined) {
    assert.deepEqual([ts.exitCode, ts.stderr], [3, ""], ts.stdout);
    assert.equal(
      ts.stdout,
      `action: hold review-round; '${ref}' names no verified repository, so no later command could match its review rows; ` +
        `nothing was written; use ${hold} in select, dispatch-check and land-check too; ` +
        `run orch.py review-round --ref '${hold}' ${tsArgv.slice(2).join(" ")}\n`,
    );
    assert.equal(readFileSync(sb.tsLedger, "utf8"), sb.content);
    assert.deepEqual(readdirSync(dirname(sb.tsLedger)), beforeFiles);
    return;
  }
  assert.equal(ts.exitCode, py.rc, `py=${py.stdout}\nts=${ts.stdout}`);
  const own = (s: string) => s.replaceAll(sb.pyLedger, "<L>").replaceAll(sb.tsLedger, "<L>");
  assert.equal(own(ts.stdout), own(py.stdout));
  assert.equal(ts.stderr, opts.lineage === true ? NOTE + py.stderr : py.stderr);
  assert.deepEqual(normRows(sb.tsLedger), normRows(sb.pyLedger));
}

function assertDefer(
  dir: string,
  ref: string,
  modeArgs: readonly string[],
  rows: readonly Row[],
  opts: { assets?: string; reason?: string; pyRc?: number } = {},
) {
  const sb = makeSandbox(opts.assets ?? "", rows);
  const py = runPython(dir, argvFor(dir, ref, modeArgs, sb.assets, sb.pyLedger), sb.env);
  if (opts.pyRc !== undefined) assert.equal(py.rc, opts.pyRc, py.stdout);
  const beforeFiles = readdirSync(dirname(sb.tsLedger));
  const lockMeter = new LockMeter();
  const ts = runReviewRoundCommand(argvFor(dir, ref, modeArgs, sb.assets, sb.tsLedger), {
    cwd: dir,
    home: sb.home,
    env: { ...sb.env, AO_ALLOW_PYTHON: "0" },
    lockMeter,
  });
  assert.deepEqual(
    ts,
    { status: "defer", reason: opts.reason ?? "cross-project ref requires Python admission" },
    `py=${py.rc} ${py.stdout} ts=${JSON.stringify(ts)}`,
  );
  assert.equal(readFileSync(sb.tsLedger, "utf8"), sb.content);
  assert.deepEqual(readdirSync(dirname(sb.tsLedger)), beforeFiles);
  assert.equal(lockMeter.attempts, 0);
}

const MODES = [
  ["self", ["--self", "--run-id", "s1"], 0, false],
  ["round", ["--run-id", "r1", "--result", "clean"], 0, true],
  ["cap", ["--cap"], 3, false],
] as const;

// --- Positive cases: Lane 3 real shapes (ord=7, ord=36, ord=52, ord=80/97) ---

const ord7Review = prRow("review-round", "app-two", "#1403", prId("org-b/app-two", "1403"), {
  run_id: "rev-1403",
  worker_run: "wrk-rev-1403",
  selection_id: "sel-1403",
  role: "reviewer",
  result: "findings",
  finding_classes: { correctness: 1 },
  paths: ["src/a.ts"],
  cycle: "c1",
  resolves: ["rev-1402"],
  evidence: ["ev-1"],
});
const ord7Rows: readonly Row[] = [
  {
    event: "select",
    repo: "app-two",
    ref: "github.com-org-b-app-two#1403",
    ref_identity: prId("org-b/app-two", "1403"),
    run_id: "sel-1403",
    worker_run: "wrk-1403",
    role: "reviewer",
    provider: "openai",
    model: "gpt-5",
    effort: "high",
    rung: "openai:gpt-5@high",
    complexity: "hard",
    risk: "low",
    ts: TS,
  },
  prRow("complete", "app-two", "#1403", prId("org-b/app-two", "1403"), {
    run_id: "wrk-1403",
    role: "implementer",
    outcome: "done",
    effective: "done",
    ui: false,
  }),
  ord7Review,
];

for (const [label, ref] of [
  ["canonical forge ref", "github.com/org-a/app-one#1403"],
  ["bare hash ref", "#1403"],
  ["pull URL", "https://github.com/org-a/app-one/pull/1403"],
] as const) {
  for (const [mode, args, expectedRc, lineage] of MODES) {
    void test(`ord=7 ${label} on ${mode} admits disjoint select/complete/review-round`, (t) => {
      pinUuid(t);
      const holdRef =
        label === "bare hash ref" && mode !== "cap" ? "github.com/org-a/app-one#1403" : undefined;
      runParity(appOne.cwd, ref, args, ord7Rows, { expectedRc, lineage, holdRef });
    });
  }
}

const ord36Row = prRow(
  "review-round",
  "app-two",
  "github.com/org-b/app-two#1405",
  prId("org-b/app-two", "1405", "pull"),
  {
    run_id: "rev-1405",
    role: "reviewer",
    result: "clean",
    paths: ["engine/x.ts"],
    ref_shadow: [{ reader: "checkout", current: "distinct", shadow: "distinct" }],
  },
);

void test("ord=36 disjoint review-round across forge ref, unnamed checkout, adapter proof, and --selection", (t) => {
  pinUuid(t);
  const ref = "github.com/org-a/app-one#1405";
  runParity(appOne.cwd, ref, ["--self", "--run-id", "s1"], [ord36Row], { expectedRc: 0 });
  runParity(appOne.cwd, ref, ["--run-id", "r1", "--result", "clean"], [ord36Row], {
    expectedRc: 0,
    lineage: true,
  });
  runParity(
    unnamedOne.cwd,
    ref,
    ["--repo-name", "app-one", "--self", "--run-id", "s1"],
    [ord36Row],
    {
      expectedRc: 0,
    },
  );
  runParity(
    appOne.cwd,
    ref,
    ["--self", "--run-id", "s1"],
    [{ ...ord36Row, ref_identity: adapterPrId("org-b/app-two", "1405") }],
    { expectedRc: 0 },
  );
  const rung = "openai:rev-y@high";
  const cleaned = "github.com-org-a-app-one#1405";
  const selectedRows: readonly Row[] = [
    ord36Row,
    {
      event: "select-receipt",
      repo: "app-one",
      ref: cleaned,
      ref_identity: prId("org-a/app-one", "1405"),
      run_id: "sel-1",
      role: "reviewer",
      complexity: "hard",
      risk: "high",
      provisional: true,
      service_tier: "default",
      rubric: null,
      rung,
      candidates: [rung],
      score_breakdown: { [rung]: { capability: 3 } },
      ts: "2026-12-26T09:50:00+00:00",
    },
    {
      event: "select",
      repo: "app-one",
      ref: cleaned,
      ref_identity: prId("org-a/app-one", "1405"),
      run_id: "sel-1",
      worker_run: "w-1",
      role: "reviewer",
      rung,
      ts: "2026-12-26T09:55:00+00:00",
    },
  ];
  runParity(
    appOne.cwd,
    ref,
    [
      "--selection",
      "sel-1",
      "--implementer",
      "impl-x",
      "--result",
      "clean",
      "--base",
      appOne.base,
      "--head",
      appOne.head,
      "--evidence",
      "ev-1",
      "--catalog",
      catalogPath,
    ],
    selectedRows,
    { expectedRc: 0, lineage: true },
  );
});

const ord52Rows: readonly Row[] = [
  prRow("review-round", "app-three", "PR-#1406", unverifiedId("1406", "pr"), {
    run_id: "rev-t-1406",
    role: "reviewer",
    result: "clean",
    base: THIRD_BASE,
    head: THIRD_HEAD,
  }),
  prRow(
    "review-round",
    "app-three",
    "PR-1406",
    {
      version: 1,
      kind: "local",
      namespace: "app-three",
      local_id: "PR-1406",
      external: "unverified",
    },
    {
      run_id: "rev-t2-1406",
      role: "reviewer",
      result: "clean",
      base: THIRD_BASE,
      head: THIRD_HEAD,
    },
  ),
  prRow("review-round", "app-two", "#1406", prId("org-b/app-two", "1406"), {
    run_id: "rev-b-1406",
    role: "reviewer",
    result: "clean",
  }),
];

for (const [mode, args, expectedRc, lineage] of MODES) {
  void test(`ord=52 3-repo collision (PR-#1406 + PR-1406 + #1406) on ${mode}`, (t) => {
    pinUuid(t);
    runParity(appOne.cwd, "github.com/org-a/app-one#1406", args, ord52Rows, {
      expectedRc,
      lineage,
    });
  });
}

const ord80Row = prRow("review-round", "app-three", "#2077", unverifiedId("2077", "unknown"), {
  run_id: "rev-2077",
  role: "reviewer",
  result: "clean",
  base: THIRD_BASE,
  head: THIRD_HEAD,
});
const ord80Rows: readonly Row[] = [ord80Row];

for (const [label, ref] of [
  ["canonical forge ref", "github.com/org-b/app-two#2077"],
  ["bare hash ref", "#2077"],
] as const) {
  for (const [mode, args, expectedRc, lineage] of MODES) {
    void test(`ord=80/97 unverified prior row (${label}) on ${mode}`, (t) => {
      pinUuid(t);
      const holdRef =
        label === "bare hash ref" && mode !== "cap" ? "github.com/org-b/app-two#2077" : undefined;
      runParity(appTwo.cwd, ref, args, ord80Rows, { expectedRc, lineage, holdRef });
    });
  }
}

void test("disjoint self-review, dispatch-check, review-cap, and implementation rows", (t) => {
  pinUuid(t);
  const id = prId("org-b/app-two", "1410");
  runParity(
    appOne.cwd,
    "github.com/org-a/app-one#1410",
    ["--self", "--run-id", "s1"],
    [
      prRow("self-review", "app-two", "github.com/org-b/app-two#1410", id, {
        run_id: "s-0",
        role: "implementer",
      }),
      prRow("dispatch-check", "app-two", "#1410", id, {
        run_id: "d-0",
        result: "ok",
        worker: "w-0",
      }),
      prRow("review-cap", "app-two", "#1410", id, { decision: "continue" }),
      prRow("implementation", "app-two", "#1410", id, { role: "implementer" }),
    ],
    { expectedRc: 0 },
  );
});

// --- Negative controls: MUST STILL HOLD / DEFER ---

const selfArgs = ["--self", "--run-id", "s1"];
void test("negative: same (authority, repo_path) under different repo label defers", () => {
  const row = prRow("review-round", "other-label", "#1403", prId("org-a/app-one", "1403"), {
    run_id: "r0",
    result: "clean",
  });
  for (const ref of ["github.com/org-a/app-one#1403", "#1403"])
    assertDefer(appOne.cwd, ref, selfArgs, [row], { pyRc: 3 });
  assertDefer(
    appOne.cwd,
    "github.com/org-a/app-one#1403",
    selfArgs,
    [{ ...row, ref_identity: adapterPrId("org-a/app-one", "1403") }],
    { pyRc: 3 },
  );
});

void test("negative: repo_aliases mapping prior repo to current repo defers", () => {
  const row = prRow("review-round", "old-app", "#1403", prId("org-b/app-two", "1403"), {
    run_id: "r0",
    result: "clean",
  });
  const assets = ALIAS_CANON + "      app-one: canon\n      old-app: canon\n";
  assertDefer(appOne.cwd, "github.com/org-a/app-one#1403", selfArgs, [row], {
    assets,
    reason: "repo_transfers needs Python",
    pyRc: 3,
  });
});

void test("negative: renamed checkout, shared commit, and shallow checkout defer", () => {
  assertDefer(renamedOne.cwd, "github.com/org-a/app-one#1403", selfArgs, [ord7Review], {
    pyRc: 3,
  });
  assertDefer(
    appOne.cwd,
    "github.com/org-a/app-one#1403",
    selfArgs,
    [{ ...ord7Review, base: appOne.base, head: appOne.head }],
    { pyRc: 3 },
  );
  const git = checkoutGit({ cwd: shallowDir, env: BASE_ENV });
  assert.equal(declaredNames(shallowDir, git), undefined);
  assert.equal(
    disjointFrom("app-two", "app-one", new Map(), () => declaredNames(shallowDir, git)),
    false,
  );
  assertDefer(shallowDir, "github.com/org-a/app-one#1403", selfArgs, [ord7Review], {
    reason: "unsupported or changed Git checkout",
  });
});

for (const [field, value] of [
  ["shadow", "x"],
  ["link", "github.com/org-a/app-one#1403"],
  ["linked_issues", ["github.com/org-a/app-one#1403"]],
  ["obligation", "must-fix"],
  ["repo_transfers", { "a/b": "c/d" }],
  ["parent_conflict", true],
  ["correction", "pr"],
  ["unknown_identity_field", "opaque"],
] as const) {
  void test(`negative: identity-bearing or unknown field ${field} defers`, () => {
    assertDefer(appOne.cwd, "github.com/org-a/app-one#1403", selfArgs, [
      { ...ord7Review, [field]: value },
    ]);
  });
}

void test("negative: missing ref_identity, non-empty claim, or mismatched ref defers", () => {
  const { ref_identity: _id, ...noId } = ord7Review;
  for (const ref of ["github.com/org-a/app-one#1403", "#1403"])
    assertDefer(appOne.cwd, ref, selfArgs, [noId]);
  assertDefer(appTwo.cwd, "github.com/org-b/app-two#2077", selfArgs, [
    { ...ord80Row, ref_identity: unverifiedId("2077", "unknown", "org-b/app-two") },
  ]);
  assertDefer(appOne.cwd, "github.com/org-a/app-one#1403", selfArgs, [
    { ...ord7Review, ref: "github.com/org-a/app-one#1403" },
  ]);
});
