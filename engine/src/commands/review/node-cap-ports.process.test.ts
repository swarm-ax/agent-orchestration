// Inventory (B7a P5, <=450 prod SLOC):
// - engine/src/commands/review/node-linked-port.ts (~85): real linked issue reader via ref_identity/repo_aliases + linkedResolutions.
// - engine/src/commands/review/node-cap-step.ts (~145): cap history, redesign rounds, pinRange, patchHold (cap-recovery), replacement hook (cap-replacement).
// - engine/src/commands/review/node-cap-ports.ts (~145): nodeRoundCapPorts, nodeCapDecideHooks, nodeCapFlowHooks, pre-write Defer guards.
// - engine/src/commands/review/entry-p5.ts (~4): dedicated P5 barrel entrypoint (Architect Check #63).
// - engine/src/commands/review/node-cap-hooks.ts (+1): export nodePatchId for P5 reuse.
// Zero .py / entry.ts / knip.json / wire-node.ts / wire.ts edits; DEFAULT_EMIT_REPLACEMENT stays false.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";

import { checkoutGit } from "../../review-pack/hermetic-git.ts";
import { DEFAULT_EMIT_REPLACEMENT } from "../landing/cap-replacement.ts";
import { parseReviewRound } from "../shared/namespace.ts";
import {
  evaluateNodeCapRecovery,
  evaluateNodeCapReplacement,
  nodeCapHistory,
  nodeRoundCapPorts,
  readLinkedIssueRows,
  validateLinkedResolutions,
} from "./entry-p5.ts";
import { runReviewRound, type Row } from "./entry.ts";
import { Defer } from "./report-text.ts";

const ROOT = realpathSync(new URL("../../../../", import.meta.url).pathname);
const ORCH = join(ROOT, "skills/agent-orchestration/scripts/orch.py");
const TEMP = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "ao-p5-unit-")));
after(() => rmSync(TEMP, { recursive: true, force: true }));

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

const readRows = (p: string): Row[] =>
  !existsSync(p)
    ? []
    : readFileSync(p, "utf8")
        .split("\n")
        .filter((l) => l !== "")
        .map((l) => JSON.parse(l) as Row);

const stripKey = (rows: readonly Row[]) => rows.map(({ idempotency_key: _k, ...rest }) => rest);

function makeRepo(name: string) {
  const cwd = join(TEMP, name);
  mkdirSync(cwd, { recursive: true });
  const git = (...args: string[]) => {
    const res = spawnSync("git", args, { cwd, env: COMMIT_ENV, encoding: "utf8" });
    assert.equal(res.status, 0, res.stderr);
    return res.stdout.trim();
  };
  git("init", "-b", "main");
  writeFileSync(join(cwd, "AGENTS.md"), "## Orchestration\n- Repo-name: demo\n");
  writeFileSync(join(cwd, "app.ts"), "line1\nline2\nline3\nline4\nline5\n");
  git("add", ".");
  git("commit", "-m", "base");
  const base = git("rev-parse", "HEAD");
  writeFileSync(join(cwd, "app.ts"), "line1-pr\nline2\nline3\nline4\nline5\n");
  git("add", ".");
  git("commit", "-m", "pr-change");
  const head = git("rev-parse", "HEAD");
  writeFileSync(join(cwd, "app.ts"), "line1-pr\nline2\nline3\nline4\nline5-v2\n");
  git("add", ".");
  git("commit", "-m", "pr-v2");
  const head2 = git("rev-parse", "HEAD");
  return { cwd, base, head, head2, git };
}

function makeSandbox(name: string, assetsText = "preferences:\n  review:\n    max_rounds: 1\n") {
  const dir = join(TEMP, `sb-${name}`);
  const home = join(dir, "home");
  const cfg = join(home, ".config/agent-orchestration");
  mkdirSync(cfg, { recursive: true });
  const [assets, ledger] = [join(cfg, "assets.yaml"), join(cfg, "ledger.jsonl")];
  writeFileSync(assets, assetsText);
  writeFileSync(ledger, "");
  const env: Record<string, string> = {
    ...BASE_ENV,
    HOME: home,
    XDG_STATE_HOME: join(home, "state"),
    AGENT_ORCHESTRATION_ASSETS: assets,
    AO_HOST_ID: "host-p5",
    AO_LEDGER_INDEX: "0",
    AO_NO_DAEMON: "1",
    PYTHONDONTWRITEBYTECODE: "1",
  };
  return { dir, home, assets, ledger, env };
}

const parseNs = (argv: readonly string[], cwd: string, home: string): Row => {
  const res = parseReviewRound(["review-round", ...argv], { cwd, home });
  assert.equal(res.status, "ok", JSON.stringify(res));
  return res.namespace;
};

const runTs = (
  argv: readonly string[],
  cwd: string,
  sb: ReturnType<typeof makeSandbox>,
  extra: Partial<Parameters<typeof nodeRoundCapPorts>[1]> = {},
) => {
  const out: string[] = [];
  const ns = parseNs([...argv, "--repo-dir", cwd, "--ledger", sb.ledger], cwd, sb.home);
  const rc = runReviewRound(
    ns,
    nodeRoundCapPorts(ns, { env: sb.env, cwd, print: (l) => out.push(l), ...extra }),
  );
  return { rc, stdout: out.map((l) => `${l}\n`).join(""), out };
};

const runPy = (argv: readonly string[], cwd: string, sb: ReturnType<typeof makeSandbox>) => {
  const res = spawnSync(
    "python3",
    ["-B", ORCH, "review-round", ...argv, "--repo-dir", cwd, "--ledger", sb.ledger],
    { cwd, env: sb.env, encoding: "utf8" },
  );
  return { rc: res.status ?? 1, stdout: res.stdout, stderr: res.stderr };
};

void test("real --cap step: below cap, missing range, final-review pin, ask, and close-and-redesign", () => {
  const repo = makeRepo("cap-basic");
  const sb = makeSandbox("cap-basic");
  // Below cap -> rc 3, no write.
  const below = runTs(["--ref", "PR-1", "--cap", "--now", "2026-12-25T10:00:00Z"], repo.cwd, sb);
  assert.equal(below.rc, 3);
  assert.ok(below.stdout.includes("review cap has not been reached (0/1)"));
  assert.equal(readRows(sb.ledger).length, 0);

  // Spend round 1 (hits cap max_rounds=1).
  const r1 = runTs(
    [
      "--ref",
      "PR-1",
      "--run-id",
      "r1",
      "--result",
      "findings",
      "--finding-class",
      "security=1",
      "--base",
      repo.base,
      "--head",
      repo.head,
      "--evidence",
      "ev1",
      "--now",
      "2026-12-25T10:01:00Z",
    ],
    repo.cwd,
    sb,
  );
  assert.equal(r1.rc, 0);

  // --cap without --base/--head -> asks for range, rc 3.
  const noRange = runTs(["--ref", "PR-1", "--cap", "--now", "2026-12-25T10:02:00Z"], repo.cwd, sb);
  assert.equal(noRange.rc, 3);
  assert.ok(noRange.stdout.includes('--base "$REVIEW_BASE" --head "$REVIEW_HEAD"'));

  // --cap with --base/--head -> pins final-review row, rc 0.
  const pinned = runTs(
    [
      "--ref",
      "PR-1",
      "--cap",
      "--base",
      repo.base,
      "--head",
      repo.head,
      "--now",
      "2026-12-25T10:03:00Z",
    ],
    repo.cwd,
    sb,
  );
  assert.equal(pinned.rc, 0);
  assert.ok(pinned.stdout.includes("review cap: PR-1: final-review"));
  const hist = nodeCapHistory(sb.ledger, "demo", "PR-1", new Map());
  assert.equal(hist.decision.decision, "final-review");
  assert.equal(hist.decision.base, repo.base);
  assert.equal(hist.decision.head, repo.head);

  // --close-and-redesign without --cap -> rc 1 with action.
  const bareClose = runTs(["--ref", "PR-1", "--close-and-redesign"], repo.cwd, sb);
  assert.equal(bareClose.rc, 1);
  assert.ok(
    bareClose.stdout.includes("--cap") && bareClose.stdout.includes("--close-and-redesign"),
  );

  // --cap --close-and-redesign -> appends close-and-redesign and prints redesign evidence.
  const closed = runTs(
    ["--ref", "PR-1", "--cap", "--close-and-redesign", "--now", "2026-12-25T10:04:00Z"],
    repo.cwd,
    sb,
  );
  assert.equal(closed.rc, 0);
  assert.ok(closed.stdout.includes("review cap: PR-1: close-and-redesign"));
  assert.ok(closed.stdout.includes("redesign evidence for PR-1:"));
});

void test("Case e / #1117 counterexample: repeated final review with --resolves writes resolution or rejects matching Python", () => {
  const repo = makeRepo("case-e-1117");
  const [sbTs, sbPy] = [makeSandbox("case-e-ts"), makeSandbox("case-e-py")];
  const seed = (sb: ReturnType<typeof makeSandbox>, runner: typeof runTs | typeof runPy) => {
    const r1 = runner(
      [
        "--ref",
        "PR-1117",
        "--run-id",
        "r1",
        "--result",
        "findings",
        "--finding-class",
        "security=1",
        "--base",
        repo.base,
        "--head",
        repo.head,
        "--evidence",
        "ev1",
        "--now",
        "2026-12-25T10:00:00Z",
      ],
      repo.cwd,
      sb,
    );
    assert.equal(r1.rc, 0);
    const cap = runner(
      [
        "--ref",
        "PR-1117",
        "--cap",
        "--base",
        repo.base,
        "--head",
        repo.head,
        "--now",
        "2026-12-25T10:01:00Z",
      ],
      repo.cwd,
      sb,
    );
    assert.equal(cap.rc, 0);
    const rows = readRows(sb.ledger);
    const lastCap = rows.at(-1) as Row;
    const { idempotency_key: _k, ...bound } = { ...lastCap, worker_run: "final-1" };
    writeFileSync(sb.ledger, `${readFileSync(sb.ledger, "utf8")}${JSON.stringify(bound)}\n`);
    const fin = runner(
      [
        "--ref",
        "PR-1117",
        "--run-id",
        "final-1",
        "--result",
        "clean",
        "--reviewer",
        "openai:claude-opus-5-5@high",
        "--implementer",
        "gemini-4-neon",
        "--base",
        repo.base,
        "--head",
        repo.head,
        "--evidence",
        "ev-final",
        "--now",
        "2026-12-25T10:02:00Z",
      ],
      repo.cwd,
      sb,
    );
    assert.equal(fin.rc, 0);
  };
  seed(sbTs, runTs);
  seed(sbPy, runPy);

  const beforeKey = readRows(sbTs.ledger).at(-1)?.idempotency_key;
  const repeatArgs = [
    "--ref",
    "PR-1117",
    "--run-id",
    "final-1",
    "--result",
    "clean",
    "--reviewer",
    "openai:claude-opus-5-5@high",
    "--implementer",
    "gemini-4-neon",
    "--base",
    repo.base,
    "--head",
    repo.head,
    "--evidence",
    "ev-final",
    "--resolves",
    "r1",
    "--now",
    "2026-12-25T10:03:00Z",
  ];
  const tsOk = runTs(repeatArgs, repo.cwd, sbTs);
  const pyOk = runPy(repeatArgs, repo.cwd, sbPy);
  assert.equal(tsOk.rc, 0);
  assert.equal(tsOk.rc, pyOk.rc);
  assert.equal(
    tsOk.stdout.replaceAll(sbTs.ledger, "<L>"),
    pyOk.stdout.replaceAll(sbPy.ledger, "<L>"),
  );
  const tsLast = readRows(sbTs.ledger).at(-1) as Row;
  assert.deepEqual(tsLast.resolves, ["r1"]);
  assert.deepEqual(tsLast.resolves_added, ["r1"]);
  assert.equal(tsLast.cap_decision, "land");
  assert.notEqual(tsLast.idempotency_key, beforeKey);
  assert.deepEqual(stripKey([tsLast]), stripKey([readRows(sbPy.ledger).at(-1) as Row]));

  // Mismatched evidence on repeated final review with --resolves must reject with exact Python action:.
  const badArgs = repeatArgs.map((x) => (x === "ev-final" ? "ev-OTHER" : x));
  const tsBad = runTs(badArgs, repo.cwd, sbTs);
  const pyBad = runPy(badArgs, repo.cwd, sbPy);
  assert.equal(tsBad.rc, 1);
  assert.equal(tsBad.rc, pyBad.rc);
  assert.equal(
    tsBad.stdout.replaceAll(sbTs.ledger, "<L>"),
    pyBad.stdout.replaceAll(sbPy.ledger, "<L>"),
  );

  // Unknown target run on repeated final review must reject with exact Python action:.
  const missArgs = repeatArgs.map((x) => (x === "r1" ? "r-missing" : x));
  const tsMiss = runTs(missArgs, repo.cwd, sbTs);
  const pyMiss = runPy(missArgs, repo.cwd, sbPy);
  assert.equal(tsMiss.rc, 1);
  assert.equal(tsMiss.rc, pyMiss.rc);
  assert.equal(
    tsMiss.stdout.replaceAll(sbTs.ledger, "<L>"),
    pyMiss.stdout.replaceAll(sbPy.ledger, "<L>"),
  );
});

void test("real linked port: reads linked issue rows via ref_identity and repo_aliases and validates cross-issue --resolves", () => {
  const repo = makeRepo("linked-port");
  const sb = makeSandbox(
    "linked-port",
    [
      "preferences:",
      "  ledger:",
      "    repo_aliases:",
      "      legacy-demo: demo",
      "  review:",
      "    max_rounds: 3",
      "",
    ].join("\n"),
  );
  const issueRow = {
    event: "review-round",
    repo: "legacy-demo",
    ref: "github.com/Org/Demo#42",
    ref_identity: {
      version: 1,
      kind: "forge",
      authority: "github.com:443",
      path: "Org/Demo.git",
      item_kind: "issue",
      item_id: "42",
    },
    run_id: "iss-r1",
    role: "reviewer",
    result: "findings",
    finding_classes: { security: 1 },
    base: repo.base,
    head: repo.head,
    dirty: false,
    ts: "2026-12-25T09:50:00+00:00",
  };
  const unrelatedRow = {
    ...issueRow,
    repo: "other-repo",
    ref: "github.com/org/other#42",
    ref_identity: {
      version: 1,
      kind: "forge",
      authority: "github.com",
      path: "org/other",
      item_kind: "issue",
      item_id: "42",
    },
    run_id: "other-r1",
  };
  writeFileSync(sb.ledger, `${JSON.stringify(issueRow)}\n${JSON.stringify(unrelatedRow)}\n`);

  const aliases = new Map([["legacy-demo", "demo"]]);
  const loaded = readLinkedIssueRows({
    path: sb.ledger,
    repo: "demo",
    prRef: "PR-77",
    linkedIssues: ["github.com/org/demo#42"],
    aliases,
    strict: true,
  });
  assert.equal(loaded.issues.length, 1);
  assert.equal(loaded.issues[0]?.row.run_id, "iss-r1");
  assert.equal(loaded.issues[0]?.ref, "github.com/org/demo#42");

  // Direct linkedResolutions accepts iss-r1 on same range, rejects other-r1.
  const turnRow: Row = {
    event: "review-round",
    repo: "demo",
    ref: "PR-77",
    run_id: "pr-r1",
    role: "reviewer",
    result: "clean",
    base: repo.base,
    head: repo.head,
    dirty: false,
  };
  const opts = {
    max_rounds: 3,
    max_self_passes: 2,
    stop_on_regression: true,
    block_followups_before_cap: false,
  };
  assert.equal(
    validateLinkedResolutions({
      turn: { ref: "PR-77", row: turnRow },
      runs: ["iss-r1"],
      linked: loaded,
      options: opts,
      retry: () => "retry",
    }),
    undefined,
  );
  const badOther = validateLinkedResolutions({
    turn: { ref: "PR-77", row: turnRow },
    runs: ["other-r1"],
    linked: loaded,
    options: opts,
    retry: () => "retry",
  });
  assert.ok(typeof badOther === "string" && badOther.includes("--resolves other-r1"));

  // End-to-end runReviewRound with linkedIssues option writes --resolves iss-r1!
  const res = runTs(
    [
      "--ref",
      "PR-77",
      "--run-id",
      "pr-r1",
      "--result",
      "clean",
      "--base",
      repo.base,
      "--head",
      repo.head,
      "--evidence",
      "ev-pr",
      "--resolves",
      "iss-r1",
      "--now",
      "2026-12-25T10:05:00Z",
    ],
    repo.cwd,
    sb,
    { linkedIssues: ["github.com/org/demo#42"] },
  );
  assert.equal(res.rc, 0, res.stdout);
  assert.deepEqual(readRows(sb.ledger).at(-1)?.resolves, ["iss-r1"]);
});

void test("P7b cap-recovery (conflict-confined b vs outside-edit c) and cap-replacement (DEFAULT_EMIT_REPLACEMENT=false)", () => {
  assert.equal(DEFAULT_EMIT_REPLACEMENT, false);
  const repo = makeRepo("p7b-recovery");
  // Create branch moving main with conflict on line1.
  repo.git("checkout", "-b", "main-move", repo.base);
  writeFileSync(join(repo.cwd, "app.ts"), "line1-main\nline2\nline3\nline4\nline5\n");
  repo.git("add", ".");
  repo.git("commit", "-m", "main-conflict");
  const newBase = repo.git("rev-parse", "HEAD");
  // Case b: resolve only line1 conflict.
  writeFileSync(join(repo.cwd, "app.ts"), "line1-resolved\nline2\nline3\nline4\nline5\n");
  repo.git("add", ".");
  repo.git("commit", "-m", "conflict-only");
  const headB = repo.git("rev-parse", "HEAD");
  // Case c counterexample: resolve line1 AND edit line5 outside conflict.
  repo.git("checkout", "-b", "outside-edit", newBase);
  writeFileSync(join(repo.cwd, "app.ts"), "line1-resolved\nline2\nline3\nline4\nline5-EXTRA\n");
  repo.git("add", ".");
  repo.git("commit", "-m", "outside-edit");
  const headC = repo.git("rev-parse", "HEAD");

  const git = checkoutGit({ cwd: repo.cwd, env: BASE_ENV });
  const final: Row = {
    base: repo.base,
    head: repo.head,
    cap_decision: "land",
    implementer: "gemini-4-neon",
  };
  const baseIn = { a: {}, root: repo.cwd, repo: "demo", ref: "PR-9", final, base: newBase };
  assert.equal(evaluateNodeCapRecovery(git, { ...baseIn, head: headB }).kind, "b");
  assert.equal(evaluateNodeCapRecovery(git, { ...baseIn, head: headC }).kind, "c");

  // Cap replacement stays gated off by default (DEFAULT_EMIT_REPLACEMENT = false).
  const caps: Row[] = [
    {
      event: "review-cap",
      repo: "demo",
      ref: "PR-9",
      decision: "final-review",
      cycle: "cy1",
      base: repo.base,
      head: repo.head,
      worker_run: "w-same",
    },
  ];
  const rounds: Row[] = [
    {
      event: "review-round",
      repo: "demo",
      ref: "PR-9",
      run_id: "w-same",
      role: "reviewer",
      result: "clean",
      dirty: false,
      base: repo.base,
      head: repo.head,
      implementer: "m1",
      model: "m2",
      cap_decision: "land",
    },
  ];
  const rep = evaluateNodeCapReplacement(
    { caps, rounds },
    { base: repo.base, head: repo.head },
    {
      a: {},
      root: repo.cwd,
      repo: "demo",
      ref: "PR-9",
      resolveFamily: (m) => (m === "m1" || m === "m2" ? "fam-a" : "fam-b"),
    },
    {
      selection: "sel-1",
      workerRun: "w-cross",
      now: "2026-12-25T10:10:00+00:00",
      implementerModel: "m1",
      reviewerModel: "m3",
    },
  );
  assert.equal(rep.projection.state, "fallback-open");
  assert.equal(rep.dispatch.kind, "rejected");
  assert.equal(rep.dispatch.code, "rollout-disabled");
});

void test("Check #62 write guard: every Defer leaves 0 output, unmutated ns, 0 writes, and 0 lockfiles", () => {
  const repo = makeRepo("p5-defers");
  const cases: readonly [string, readonly string[], string?][] = [
    ["idempotency-key", ["--ref", "PR-1", "--cap", "--idempotency-key", "k1"]],
    ["adjudicate", ["--ref", "PR-1", "--run-id", "r1", "--result", "clean", "--adjudicate"]],
    [
      "post-cap-once",
      ["--ref", "PR-1", "--cap"],
      "preferences:\n  review:\n    max_rounds: 1\n    post_cap_fix_review: once\n",
    ],
    ["brief", ["--ref", "PR-1", "--brief"]],
    ["text-only", ["--ref", "PR-1", "--text-only"]],
    ["land", ["--ref", "PR-1", "--run-id", "r1", "--land", "--adapter", "github"]],
  ];
  for (const [label, argv, assets] of cases) {
    const sb = makeSandbox(`defer-${label}`, assets);
    const ns = parseNs([...argv, "--repo-dir", repo.cwd, "--ledger", sb.ledger], repo.cwd, sb.home);
    const snap = JSON.stringify(ns);
    const out: string[] = [];
    assert.throws(
      () =>
        runReviewRound(
          ns,
          nodeRoundCapPorts(ns, { env: sb.env, cwd: repo.cwd, print: (l) => out.push(l) }),
        ),
      Defer,
      label,
    );
    assert.deepEqual(
      [out, JSON.stringify(ns), readFileSync(sb.ledger, "utf8")],
      [[], snap, ""],
      label,
    );
    assert.deepEqual(
      [
        existsSync(`${sb.ledger}.reviews.lock.sqlite`),
        existsSync(`${sb.ledger}.write.lock.sqlite`),
        existsSync(`${sb.ledger}.gates.json`),
      ],
      [false, false, false],
      label,
    );
  }
});
