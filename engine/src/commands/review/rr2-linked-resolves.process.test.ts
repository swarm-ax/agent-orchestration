// Core-RR2 Slice C differential tests: git delta, cross-range, and range-diff evidence checks
// for linked-issue --resolves (Refs #618, Refs #1716), compared byte-for-byte against Python.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { after, test } from "node:test";

import { refIdentity } from "../ledger/attempt.ts";
import { parseReviewRound } from "../shared/namespace.ts";
import * as p5 from "./entry.ts";
import { runReviewRound, type ReviewOptions, type Row } from "./entry.ts";
import type { MergeEvidenceContext } from "./merge-evidence.ts";
import { inputGit } from "./node-cap-hooks.ts";
import { Defer } from "./report-text.ts";

const join = (...parts: string[]) => parts.join("/").replaceAll("//", "/");
const ROOT = fs.realpathSync(new URL("../../../../", import.meta.url).pathname);
const ORCH = join(ROOT, "skills/agent-orchestration/scripts/orch.py");
const TEMP = fs.realpathSync(fs.mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "ao-rr2c-")));
after(() => fs.rmSync(TEMP, { recursive: true, force: true, maxRetries: 3 }));

const BASE_ENV: Record<string, string> = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  LC_ALL: "C.UTF-8",
};
const COMMIT_ENV: Record<string, string> = {
  ...BASE_ENV,
  GIT_AUTHOR_NAME: "T",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "T",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
};
const ISSUE_REF = "github.com/org/demo#42";
const ISSUE_ID = {
  version: 1,
  kind: "forge",
  authority: "github.com",
  path: "org/demo",
  item_kind: "issue",
  item_id: "42",
};
const OPTS: ReviewOptions = {
  max_rounds: 3,
  stop_on_regression: true,
  block_followups_before_cap: false,
  after_cap_blocking: ["regression-vs-base", "security", "data-loss"],
};
const LINKED = { linkedIssues: [ISSUE_REF] };
function makeRepo(name: string) {
  const cwd = join(TEMP, name);
  fs.mkdirSync(cwd, { recursive: true });
  const git = (...args: string[]) => {
    const r = spawnSync("git", args, { cwd, env: COMMIT_ENV, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  const commit = (file: string, text: string, msg: string) => {
    fs.writeFileSync(join(cwd, file), text);
    git("add", file);
    git("commit", "-m", msg);
    return git("rev-parse", "HEAD");
  };
  git("init", "-b", "main");
  fs.writeFileSync(join(cwd, "AGENTS.md"), "## Orchestration\n- Repo-name: demo\n");
  fs.writeFileSync(join(cwd, "app.ts"), "export const a = 0;\nexport const b = 0;\n");
  fs.writeFileSync(join(cwd, "other.ts"), "export const o = 0;\n");
  git("add", ".");
  git("commit", "-m", "base");
  const base = git("rev-parse", "HEAD");
  const v1 =
    "export const a = 1;\nexport const b = 2;\nexport const c = 3;\nexport const d = 4;\nexport const e = 5;\n";
  const head1 = commit("app.ts", v1, "feat");
  const head2 = commit("app.ts", v1.replace("e = 5", "e = 6"), "fix");
  const head3 = commit("app.ts", v1.replace("e = 5", "e = 8"), "fix-2");
  git("checkout", "-b", "empty-succ", head1);
  git("commit", "--allow-empty", "-m", "empty-followup");
  const emptyHead = git("rev-parse", "HEAD");
  git("checkout", "-b", "main-move", base);
  const base2 = commit("other.ts", "export const o = 1;\n", "main-advance");
  git("checkout", "-b", "auto-merge", head1);
  git("merge", "--no-edit", base2);
  const mergeHead = git("rev-parse", "HEAD");
  git("checkout", "-b", "rebased", base2);
  const rebasedHead = commit("app.ts", v1, "feat");
  const rebasedFix = commit("app.ts", v1.replace("e = 5", "e = 7"), "fix-after-rebase");
  git("checkout", "-b", "rebased-amended", base2);
  const rebasedAmended = commit("app.ts", v1.replace("e = 5", "e = 10"), "feat");
  const unpairedHead = commit("app.ts", v1.replace("e = 5", "e = 11"), "extra-unpaired");
  return {
    cwd,
    base,
    head1,
    head2,
    head3,
    emptyHead,
    base2,
    mergeHead,
    rebasedHead,
    rebasedFix,
    rebasedAmended,
    unpairedHead,
  };
}

function makeSandbox(name: string) {
  const home = join(TEMP, `sb-${name}`, "home");
  const cfg = join(home, ".config/agent-orchestration");
  fs.mkdirSync(cfg, { recursive: true });
  const [assets, ledger, catalog] = ["assets.yaml", "ledger.jsonl", "catalog.yaml"].map((f) =>
    join(cfg, f),
  ) as [string, string, string];
  fs.writeFileSync(assets, "preferences:\n  review:\n    max_rounds: 3\n");
  fs.writeFileSync(ledger, "");
  fs.writeFileSync(
    catalog,
    "models:\n  - id: impl-a\n    family: fam-a\n  - id: rev-b\n    family: fam-b\n",
  );
  const env: Record<string, string> = {
    ...BASE_ENV,
    HOME: home,
    CODEX_HOME: join(home, "codex"),
    CLAUDE_CONFIG_DIR: join(home, "claude"),
    XDG_STATE_HOME: join(home, "state"),
    AGENT_ORCHESTRATION_ASSETS: assets,
    AO_HOST_ID: "host-rr2c",
    AO_LEDGER_INDEX: "0",
    AO_NO_DAEMON: "1",
    PYTHONDONTWRITEBYTECODE: "1",
  };
  return { home, assets, ledger, catalog, env };
}
type Sandbox = ReturnType<typeof makeSandbox>;
const norm = (text: string, sb: Sandbox) =>
  text.replaceAll(sb.ledger, "<L>").replaceAll(sb.catalog, "<C>").replaceAll(sb.assets, "<A>");
const readRows = (p: string): Row[] =>
  fs
    .readFileSync(p, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Row);
const writeRows = (p: string, rows: readonly Row[]) => {
  const text = `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`;
  fs.writeFileSync(p, text);
  return text;
};
const sandboxes = (name: string): readonly [Sandbox, Sandbox] => [
  makeSandbox(`${name}-ts`),
  makeSandbox(`${name}-py`),
];
const roundRow = (
  ref: string,
  runId: string,
  base: string,
  head: string,
  result: "clean" | "findings",
  extra: Row = {},
): Row => ({
  event: "review-round",
  repo: "demo",
  ref,
  run_id: runId,
  role: "reviewer",
  result,
  base,
  head,
  dirty: false,
  evidence: [`ev-${runId}`],
  ts: "2026-12-25T09:05:00+00:00",
  ref_identity: refIdentity("demo", ref),
  ...extra,
});
const findingRow = (
  ref: string,
  runId: string,
  base: string,
  head: string,
  isIssue: boolean,
  ts = "2026-12-25T09:00:00+00:00",
): Row =>
  roundRow(ref, runId, base, head, "findings", {
    finding_classes: { security: 1 },
    ts,
    ref_identity: isIssue ? ISSUE_ID : refIdentity("demo", ref),
  });
const cleanRow = (ref: string, runId: string, base: string, head: string, extra: Row = {}): Row =>
  roundRow(ref, runId, base, head, "clean", extra);
const qualClean = (ref: string, runId: string, base: string, head: string): Row =>
  cleanRow(ref, runId, base, head, {
    provider: "p2",
    model: "rev-b",
    effort: "high",
    family: "fam-b",
    implementer: "impl-a",
    author_family: "fam-a",
    relation: "cross-family",
  });
const scopeRow = (ref: string, base: string, head: string, ts: string): Row => ({
  event: "implementation",
  repo: "demo",
  ref,
  base,
  head,
  role: "implementer",
  provider: "p1",
  model: "impl-a",
  effort: "high",
  family: "fam-a",
  ts,
  ref_identity: refIdentity("demo", ref),
});
const rnd = (ref: string, id: string, base: string, head: string, extra: readonly string[] = []) =>
  `--ref ${ref} --run-id ${id} --result clean --base ${base} --head ${head} --evidence ev-${id} --now 2026-12-25T10:00:00Z`
    .split(" ")
    .concat(extra);
function runTs(
  argv: readonly string[],
  cwd: string,
  sb: Sandbox,
  extra: Partial<p5.NodeCapRoundOptions> = LINKED,
) {
  const out: string[] = [];
  const full = [...argv, "--repo-dir", cwd, "--ledger", sb.ledger];
  const parsed = parseReviewRound(["review-round", ...full], { cwd, home: sb.home });
  assert.equal(parsed.status, "ok", JSON.stringify(parsed));
  const rc = runReviewRound(
    parsed.namespace,
    p5.nodeRoundCapPorts(parsed.namespace, {
      env: sb.env,
      cwd,
      print: (l) => out.push(l),
      ...extra,
    }),
  );
  return { rc, stdout: out.map((l) => `${l}\n`).join("") };
}
function runPy(argv: readonly string[], cwd: string, sb: Sandbox) {
  const r = spawnSync(
    "python3",
    ["-B", ORCH, "review-round", ...argv, "--repo-dir", cwd, "--ledger", sb.ledger],
    { cwd, env: { ...sb.env, AO_ENGINE: "python", _AO_HANDED_OFF: "1" }, encoding: "utf8" },
  );
  return { rc: r.status ?? 1, stdout: r.stdout, stderr: r.stderr };
}
function pyEmptyDelta(
  cwd: string,
  sb: Sandbox,
  row: Row,
  pairs: readonly (readonly [number, Row])[],
  history: readonly Row[],
): string | null {
  const script =
    'import json,sys,types;sys.path.insert(0,"skills/agent-orchestration/scripts");import orch;' +
    'c=orch._review_outcome.args[0];r=c._sibling_module("orch_review_receipts");' +
    "cwd,row,pairs,hist,opts=json.load(sys.stdin);" +
    'a=types.SimpleNamespace(assets=None,catalog=None,ledger=None,ref=row["ref"],repo=row["repo"]);' +
    "v=r.empty_delta_resolution_action(c,a,cwd,row,[tuple(p) for p in pairs],opts,hist);" +
    'print(json.dumps(f"hold review; {v}" if v is not None else None))';
  const r = spawnSync("python3", ["-B", "-c", script], {
    cwd: ROOT,
    env: sb.env,
    encoding: "utf8",
    input: JSON.stringify([cwd, row, pairs, history, OPTS]),
  });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout) as string | null;
}
const pairOf = (cwd: string, env: Record<string, string>) => ({
  git: inputGit(cwd, env),
  repoDir: cwd,
  commandArgs: { ref: "PR-1", repo: "demo" },
});
const checkRes = (
  ref: string,
  row: Row,
  runs: readonly string[],
  linked: p5.LinkedReadResult,
  extra: p5.LinkedEvidence = {},
) =>
  p5.validateLinkedResolutions({
    turn: { ref, row },
    runs,
    linked,
    options: OPTS,
    retry: () => "<retry>",
    ...extra,
  });
const expectDeferNoWrite = (
  argv: readonly string[],
  cwd: string,
  sb: Sandbox,
  seed: string,
  needle?: string,
) => {
  assert.throws(
    () => runTs(argv, cwd, sb),
    (e: unknown) => e instanceof Defer && (needle === undefined || e.message.includes(needle)),
  );
  assert.equal(fs.readFileSync(sb.ledger, "utf8"), seed);
  assert.equal(fs.existsSync(`${sb.ledger}.reviews.lock.sqlite`), false);
};

void test("delta resolution across linked PR/issue rounds matches Python (valid, empty, missing diff)", () => {
  const repo = makeRepo("delta");
  const seed = (sb: Sandbox, asIssue: boolean) =>
    writeRows(sb.ledger, [
      findingRow(asIssue ? ISSUE_REF : "PR-1", "iss-r1", repo.base, repo.head1, asIssue),
      cleanRow("PR-1", "pr-base", repo.base, repo.head1),
    ]);
  const [sbTs1, sbPy1] = sandboxes("delta-ok");
  seed(sbTs1, true);
  seed(sbPy1, false);
  const okArgs = rnd(
    "PR-1",
    "pr-r2",
    repo.base,
    repo.head2,
    `--delta-from ${repo.head1} --resolves iss-r1`.split(" "),
  );
  const [tsOk, pyOk] = [runTs(okArgs, repo.cwd, sbTs1), runPy(okArgs, repo.cwd, sbPy1)];
  assert.deepEqual([tsOk.rc, pyOk.rc], [0, 0]);
  assert.ok(tsOk.stdout.includes("round: 2/3 for PR-1\n"));
  assert.ok(tsOk.stdout.includes("resolved findings: iss-r1\naction: review complete\n"));
  assert.deepEqual(readRows(sbTs1.ledger).at(-1)?.resolves, ["iss-r1"]);

  const [sbTs2, sbPy2] = sandboxes("delta-empty");
  const before = seed(sbTs2, true);
  seed(sbPy2, false);
  const emptyArgs = rnd(
    "PR-1",
    "pr-r3",
    repo.base,
    repo.emptyHead,
    `--delta-from ${repo.head1} --resolves iss-r1`.split(" "),
  );
  const [tsEmpty, pyEmpty] = [runTs(emptyArgs, repo.cwd, sbTs2), runPy(emptyArgs, repo.cwd, sbPy2)];
  assert.deepEqual([tsEmpty.rc, norm(tsEmpty.stdout, sbTs2)], [1, norm(pyEmpty.stdout, sbPy2)]);
  assert.ok(tsEmpty.stdout.includes(`delta ${repo.head1}..${repo.emptyHead} is empty`));
  assert.equal(fs.readFileSync(sbTs2.ledger, "utf8"), before);

  const missingSha = "d".repeat(40);
  const prior = findingRow(ISSUE_REF, "iss-r1", repo.base, repo.head1, true);
  const turnRow = cleanRow("PR-1", "pr-r4", repo.base, repo.head2, { delta_from: missingSha });
  const tsMissing = checkRes(
    "PR-1",
    turnRow,
    ["iss-r1"],
    { pr: [], issues: [{ at: 0, ref: ISSUE_REF, row: prior }] },
    { pair: pairOf(repo.cwd, sbTs2.env) },
  );
  assert.equal(tsMissing, pyEmptyDelta(repo.cwd, sbPy2, turnRow, [[1, prior]], [prior]));
  assert.ok(tsMissing.includes(`cannot read delta ${missingSha}..${repo.head2}`));
});

void test("cross-range resolution across linked PR/issue rounds matches Python", () => {
  const repo = makeRepo("cross");
  for (const [label, base, head, wantRc] of [
    ["same-tree-succ", repo.base, repo.emptyHead, 0],
    ["auto-merge", repo.base2, repo.mergeHead, 0],
    ["rebased-cross-base", repo.base2, repo.rebasedAmended, 0],
    ["out-of-range", repo.base, repo.head2, 1],
    ["unpaired-cross-base", repo.base2, repo.unpairedHead, 1],
  ] as const) {
    const [sbTs, sbPy] = sandboxes(`x-${label}`);
    const seedTs = writeRows(sbTs.ledger, [
      findingRow(ISSUE_REF, "iss-r1", repo.base, repo.head1, true),
    ]);
    writeRows(sbPy.ledger, [findingRow("PR-1", "iss-r1", repo.base, repo.head1, false)]);
    const args = rnd("PR-1", "pr-r2", base, head, ["--resolves", "iss-r1"]);
    const [ts, py] = [runTs(args, repo.cwd, sbTs), runPy(args, repo.cwd, sbPy)];
    assert.deepEqual([ts.rc, py.rc], [wantRc, wantRc], label);
    if (wantRc === 0) {
      assert.ok(
        ts.stdout.includes("round: 1/3 for PR-1\n") &&
          ts.stdout.includes("resolved findings: iss-r1\naction: review complete\n"),
        label,
      );
      assert.deepEqual(readRows(sbTs.ledger).at(-1)?.resolves, ["iss-r1"], label);
    } else {
      assert.equal(norm(ts.stdout, sbTs), norm(py.stdout, sbPy), label);
      assert.equal(fs.readFileSync(sbTs.ledger, "utf8"), seedTs, label);
    }
  }
});

const rdArgs = (
  sb: Sandbox,
  ref: string,
  repo: ReturnType<typeof makeRepo>,
  extra: readonly string[],
) =>
  rnd(
    ref,
    "pr-r2",
    repo.base2,
    repo.rebasedFix,
    `--rebase-from ${repo.base}..${repo.head1} --resolves iss-r1 --catalog ${sb.catalog}`
      .split(" ")
      .concat(extra),
  );

void test("range-diff linked-issue resolution turn (valid & rejected) matches Python", () => {
  const repo = makeRepo("rangediff");
  const ref = "feat-201";
  const seed = (sb: Sandbox, asIssue: boolean) =>
    writeRows(sb.ledger, [
      scopeRow(ref, repo.base, repo.head1, "2026-12-25T08:50:00+00:00"),
      scopeRow(ref, repo.base2, repo.rebasedFix, "2026-12-25T08:55:00+00:00"),
      qualClean(ref, "pr-r1", repo.base, repo.head1),
      findingRow(
        asIssue ? ISSUE_REF : ref,
        "iss-r1",
        repo.base2,
        repo.rebasedHead,
        asIssue,
        "2026-12-25T09:10:00+00:00",
      ),
    ]);
  const [sbTs1, sbPy1] = sandboxes("rd-ok");
  seed(sbTs1, true);
  seed(sbPy1, false);
  const okExtra =
    `--delta-from ${repo.rebasedHead} --implementer impl-a --reviewer p:rev-b@high`.split(" ");
  const [tsOk, pyOk] = [
    runTs(rdArgs(sbTs1, ref, repo, okExtra), repo.cwd, sbTs1),
    runPy(rdArgs(sbPy1, ref, repo, okExtra), repo.cwd, sbPy1),
  ];
  assert.deepEqual([tsOk.rc, pyOk.rc], [0, 0], `ts=${tsOk.stdout}\npy=${pyOk.stdout}`);
  assert.ok(tsOk.stdout.includes(`round: 2/3 for ${ref}\n`));
  assert.ok(tsOk.stdout.includes("resolved findings: iss-r1\naction: review complete\n"));
  const written = readRows(sbTs1.ledger).at(-1);
  assert.deepEqual([written?.scope, written?.resolves], ["range-diff", ["iss-r1"]]);

  for (const [label, flags, expectText] of [
    [
      "nodelta",
      "--implementer impl-a --reviewer p:rev-b@high",
      "covers only the range-diff; record a full review",
    ],
    [
      "badimpl",
      `--delta-from ${repo.rebasedHead} --implementer rev-b --reviewer p:impl-a@high`,
      "pass --implementer impl-a",
    ],
  ] as const) {
    const [sbT, sbP] = sandboxes(`rd-${label}`);
    const before = seed(sbT, true);
    seed(sbP, false);
    const extra = flags.split(" ");
    const [ts, py] = [
      runTs(rdArgs(sbT, ref, repo, extra), repo.cwd, sbT),
      runPy(rdArgs(sbP, ref, repo, extra), repo.cwd, sbP),
    ];
    assert.deepEqual([ts.rc, norm(ts.stdout, sbT)], [1, norm(py.stdout, sbP)], label);
    assert.ok(ts.stdout.includes(expectText), label);
    assert.equal(fs.readFileSync(sbT.ledger, "utf8"), before, label);
  }

  const mergeCtx: MergeEvidenceContext = {
    git: inputGit(repo.cwd, sbTs1.env),
    repoDir: repo.cwd,
    path: sbTs1.ledger,
    aliases: new Map(),
    implementerRuns: new Set(),
    orchestratorRuns: () => new Set(),
    preserves: () => false,
    a: { ref: "PR-1", repo: "demo" },
    catalog: () => new Map(),
    chainAutomaticMerges: false,
    crossFamilyHighRisk: false,
    allowSameFamily: () => true,
  };
  const mergeRow = cleanRow("PR-1", "pr-m1", repo.base2, repo.mergeHead, {
    scope: "merge-resolution",
    old_base: repo.base,
    old_head: repo.head1,
  });
  const mergeIss = [
    { at: 0, ref: ISSUE_REF, row: findingRow(ISSUE_REF, "iss-r1", repo.base, repo.head1, true) },
  ];
  assert.equal(
    checkRes("PR-1", mergeRow, ["iss-r1"], { pr: [], issues: mergeIss }, { merge: mergeCtx }),
    "review pr-m1 covers only the range-diff; record a full review with <retry>",
  );
});

void test("negative controls: missing PairCtx, adjudication_ids, two-ref run defer; #1729 r2 intact", () => {
  const repo = makeRepo("neg");
  const sb = makeSandbox("neg");
  const pair = pairOf(repo.cwd, sb.env);
  const issFinding = findingRow(ISSUE_REF, "iss-r1", repo.base, repo.head1, true);
  const linked = { pr: [], issues: [{ at: 0, ref: ISSUE_REF, row: issFinding }] };

  for (const row of [
    cleanRow("PR-1", "r2", repo.base, repo.head2, { delta_from: repo.head1 }),
    cleanRow("PR-1", "r2", repo.base, repo.emptyHead),
  ])
    assert.throws(() => checkRes("PR-1", row, ["iss-r1"], linked), Defer);

  const adjSeed = writeRows(sb.ledger, [{ ...issFinding, adjudication_ids: ["adj-1"] }]);
  expectDeferNoWrite(
    rnd("PR-1", "pr-r2", repo.base, repo.emptyHead, ["--resolves", "iss-r1"]),
    repo.cwd,
    sb,
    adjSeed,
  );

  const prSame = findingRow("PR-1", "iss-r1", repo.base, repo.head1, false);
  const twoRef = {
    pr: [{ at: 0, ref: "PR-1", row: prSame }],
    issues: [{ at: 1, ref: ISSUE_REF, row: issFinding }],
  };
  assert.throws(
    () =>
      checkRes("PR-1", cleanRow("PR-1", "pr-r2", repo.base, repo.emptyHead), ["iss-r1"], twoRef, {
        pair,
      }),
    Defer,
  );

  const prFinding = findingRow("PR-1", "pr-f1", repo.base, repo.head1, false);
  const refused = checkRes(
    ISSUE_REF,
    cleanRow(ISSUE_REF, "iss-r2", repo.base, repo.emptyHead),
    ["pr-f1"],
    { pr: [{ at: 0, ref: "PR-1", row: prFinding }], issues: [] },
    { pair },
  );
  assert.ok(
    typeof refused === "string" &&
      refused.startsWith("--resolves pr-f1 requires an earlier findings run for this item"),
    refused,
  );
});

void test("R1 F1: unverified linked range-diff/delta history never widens deltaCoverage", () => {
  const repo = makeRepo("r1-f1");
  const f1Args = rnd(
    "PR-1",
    "pr-r3",
    repo.base,
    repo.head3,
    `--delta-from ${repo.head2} --resolves iss-f1`.split(" "),
  );
  const sbRd = makeSandbox("r1-f1-rd");
  const rdSeed = writeRows(sbRd.ledger, [
    findingRow(ISSUE_REF, "iss-f1", repo.base, repo.head1, true),
    cleanRow(ISSUE_REF, "iss-bad-rd", repo.base, repo.head2, {
      scope: "range-diff",
      old_base: repo.base2,
      old_head: repo.rebasedHead,
      delta_from: repo.head1,
      ref_identity: ISSUE_ID,
    }),
    cleanRow("PR-1", "pr-base", repo.base, repo.head2),
  ]);
  expectDeferNoWrite(f1Args, repo.cwd, sbRd, rdSeed, "range-diff resolution history");

  const sbChain = makeSandbox("r1-f1-chain");
  const chainSeed = writeRows(sbChain.ledger, [
    findingRow(ISSUE_REF, "iss-f1", repo.base, repo.head1, true),
    cleanRow(ISSUE_REF, "iss-d2", repo.base, repo.head2, {
      delta_from: repo.head1,
      ref_identity: ISSUE_ID,
    }),
    cleanRow("PR-1", "pr-base", repo.base, repo.head2),
  ]);
  expectDeferNoWrite(f1Args, repo.cwd, sbChain, chainSeed, "chained delta resolution history");
});

void test("R1 F2: duplicate run_id across PR + linked issue + --rebase-from without delta defers before lock", () => {
  const repo = makeRepo("r1-f2");
  const sb = makeSandbox("r1-f2");
  const ref = "feat-202";
  const seed = writeRows(sb.ledger, [
    scopeRow(ref, repo.base, repo.head1, "2026-12-25T08:50:00+00:00"),
    scopeRow(ref, repo.base2, repo.rebasedFix, "2026-12-25T08:55:00+00:00"),
    qualClean(ref, "dup-r1", repo.base, repo.head1),
    findingRow(
      ISSUE_REF,
      "dup-r1",
      repo.base2,
      repo.rebasedHead,
      true,
      "2026-12-25T09:10:00+00:00",
    ),
  ]);
  const f2Args = rnd(
    ref,
    "pr-r2",
    repo.base2,
    repo.rebasedFix,
    `--rebase-from ${repo.base}..${repo.head1} --resolves dup-r1 --implementer impl-a --reviewer p:rev-b@high --catalog ${sb.catalog}`.split(
      " ",
    ),
  );
  expectDeferNoWrite(f2Args, repo.cwd, sb, seed, "run under two refs");
});
