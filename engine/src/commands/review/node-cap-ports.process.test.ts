// Inventory (B7a P5, <=450 prod SLOC):
// - engine/src/commands/review/node-linked-port.ts (~100): real linked issue reader via ref_identity/repo_aliases + linkedResolutions.
// - engine/src/commands/review/node-cap-step.ts (~130): cap history, pinRange, cap-recovery, cap-replacement, locked cap writer.
// - engine/src/commands/review/node-cap-ports.ts (~165): nodeRoundCapPorts, nodeCapDecideHooks, pre-write Defer guards.
// - engine/src/commands/review/entry-p5.ts (3): dedicated P5 barrel entrypoint (Architect Check #63).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { after, test } from "node:test";

import { spawnUtf8Exec } from "../../core/entry.ts";
import { checkoutGit } from "../../review-pack/hermetic-git.ts";
import { DEFAULT_EMIT_REPLACEMENT } from "../landing/cap-replacement.ts";
import { parseReviewRound } from "../shared/namespace.ts";
import * as p5 from "./entry.ts";
import { runReviewRound, type ReviewOptions, type Row } from "./entry.ts";
import { Defer } from "./report-text.ts";

const join = (...parts: string[]) => parts.join("/").replaceAll("//", "/");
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
const stripMeta = (rows: readonly Row[]) =>
  rows.map(({ idempotency_key: _k, ref_shadow: _s, ...rest }) => rest);

function makeRepo(name: string) {
  const cwd = join(TEMP, name);
  mkdirSync(cwd, { recursive: true });
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd, env: COMMIT_ENV, encoding: "utf8" }).trim();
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
  return { cwd, base, head, head2: git("rev-parse", "HEAD"), git };
}

function makeSandbox(name: string, assetsText = "preferences:\n  review:\n    max_rounds: 1\n") {
  const [dir, home] = [join(TEMP, `sb-${name}`), join(TEMP, `sb-${name}`, "home")];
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
  extra: Partial<p5.NodeCapRoundOptions> = {},
) => {
  const out: string[] = [];
  const ns = parseNs([...argv, "--repo-dir", cwd, "--ledger", sb.ledger], cwd, sb.home);
  const rc = runReviewRound(
    ns,
    p5.nodeRoundCapPorts(ns, { env: sb.env, cwd, print: (l) => out.push(l), ...extra }),
  );
  return { rc, stdout: out.map((l) => `${l}\n`).join(""), out };
};
const runPy = (argv: readonly string[], cwd: string, sb: ReturnType<typeof makeSandbox>) => {
  const res = spawnUtf8Exec({
    file: "python3",
    args: ["-B", ORCH, "review-round", ...argv, "--repo-dir", cwd, "--ledger", sb.ledger],
    cwd,
    env: sb.env,
    input: new Uint8Array(),
    timeoutMs: undefined,
  });
  assert.equal(res.kind, "exit");
  return {
    rc: res.status,
    stdout: Buffer.from(res.stdout).toString("utf8"),
    stderr: Buffer.from(res.stderr).toString("utf8"),
  };
};
const rnd = (
  ref: string,
  id: string,
  res: string,
  base: string,
  head: string,
  ev: string,
  extra: readonly string[] = [],
) =>
  `--ref ${ref} --run-id ${id} --result ${res} --base ${base} --head ${head} --evidence ${ev}`
    .split(" ")
    .concat(extra);

void test("real --cap step: below cap, missing range, final-review pin, and close-and-redesign", () => {
  const [repo, sb] = [makeRepo("cap-basic"), makeSandbox("cap-basic")];
  const below = runTs(["--ref", "PR-1", "--cap", "--now", "2026-12-25T10:00:00Z"], repo.cwd, sb);
  assert.equal(below.rc, 3);
  assert.ok(below.stdout.includes("review cap has not been reached (0/1)"));
  assert.equal(readRows(sb.ledger).length, 0);

  const r1 = runTs(
    rnd("PR-1", "r1", "findings", repo.base, repo.head, "ev1", [
      "--finding-class",
      "security=1",
      "--now",
      "2026-12-25T10:01:00Z",
    ]),
    repo.cwd,
    sb,
  );
  assert.equal(r1.rc, 0);
  const noRange = runTs(["--ref", "PR-1", "--cap", "--now", "2026-12-25T10:02:00Z"], repo.cwd, sb);
  assert.equal(noRange.rc, 3);
  assert.ok(noRange.stdout.includes('--base "$REVIEW_BASE" --head "$REVIEW_HEAD"'));

  const pinned = runTs(
    `--ref PR-1 --cap --base ${repo.base} --head ${repo.head} --now 2026-12-25T10:03:00Z`.split(
      " ",
    ),
    repo.cwd,
    sb,
  );
  assert.equal(pinned.rc, 0);
  assert.ok(pinned.stdout.includes("review cap: PR-1: final-review"));
  const hist = p5.nodeCapHistory(sb.ledger, "demo", "PR-1", new Map());
  assert.deepEqual(
    [hist.decision.decision, hist.decision.base, hist.decision.head],
    ["final-review", repo.base, repo.head],
  );

  const bareClose = runTs(["--ref", "PR-1", "--close-and-redesign"], repo.cwd, sb);
  assert.equal(bareClose.rc, 1);
  assert.ok(
    bareClose.stdout.includes("--cap") && bareClose.stdout.includes("--close-and-redesign"),
  );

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
  const [repo, sbTs, sbPy] = [
    makeRepo("case-e-1117"),
    makeSandbox("case-e-ts"),
    makeSandbox("case-e-py"),
  ];
  const finBase = rnd("PR-1117", "final-1", "clean", repo.base, repo.head, "ev-final", [
    "--reviewer",
    "openai:claude-opus-5-5@high",
    "--implementer",
    "gemini-4-neon",
  ]);
  const seed = (sb: ReturnType<typeof makeSandbox>, runner: typeof runTs | typeof runPy) => {
    assert.equal(
      runner(
        rnd("PR-1117", "r1", "findings", repo.base, repo.head, "ev1", [
          "--finding-class",
          "security=1",
          "--now",
          "2026-12-25T10:00:00Z",
        ]),
        repo.cwd,
        sb,
      ).rc,
      0,
    );
    assert.equal(
      runner(
        `--ref PR-1117 --cap --base ${repo.base} --head ${repo.head} --now 2026-12-25T10:01:00Z`.split(
          " ",
        ),
        repo.cwd,
        sb,
      ).rc,
      0,
    );
    const prevCap: Row = readRows(sb.ledger).at(-1) ?? {};
    const { idempotency_key: _k, ...bound } = { ...prevCap, worker_run: "final-1" } as Row;
    writeFileSync(sb.ledger, `${readFileSync(sb.ledger, "utf8")}${JSON.stringify(bound)}\n`);
    assert.equal(runner([...finBase, "--now", "2026-12-25T10:02:00Z"], repo.cwd, sb).rc, 0);
  };
  seed(sbTs, runTs);
  seed(sbPy, runPy);

  const beforeKey = readRows(sbTs.ledger).at(-1)?.idempotency_key;
  const repeatArgs = [...finBase, "--resolves", "r1", "--now", "2026-12-25T10:03:00Z"];
  const [tsOk, pyOk] = [runTs(repeatArgs, repo.cwd, sbTs), runPy(repeatArgs, repo.cwd, sbPy)];
  assert.deepEqual(
    [tsOk.rc, tsOk.stdout.replaceAll(sbTs.ledger, "<L>")],
    [0, pyOk.stdout.replaceAll(sbPy.ledger, "<L>")],
  );
  const tsLast = readRows(sbTs.ledger).at(-1) as Row;
  assert.deepEqual(
    [tsLast.resolves, tsLast.resolves_added, tsLast.cap_decision],
    [["r1"], ["r1"], "land"],
  );
  assert.notEqual(tsLast.idempotency_key, beforeKey);
  assert.deepEqual(stripMeta([tsLast]), stripMeta([readRows(sbPy.ledger).at(-1) as Row]));

  for (const args of [
    repeatArgs.map((x) => (x === "ev-final" ? "ev-OTHER" : x)),
    repeatArgs.map((x) => (x === "r1" ? "r-missing" : x)),
  ]) {
    const [tsR, pyR] = [runTs(args, repo.cwd, sbTs), runPy(args, repo.cwd, sbPy)];
    assert.deepEqual(
      [tsR.rc, tsR.stdout.replaceAll(sbTs.ledger, "<L>")],
      [1, pyR.stdout.replaceAll(sbPy.ledger, "<L>")],
    );
  }
});

void test("real linked port: reads linked issue rows via ref_identity and repo_aliases and validates cross-issue --resolves", () => {
  const repo = makeRepo("linked-port");
  const sb = makeSandbox(
    "linked-port",
    "preferences:\n  ledger:\n    repo_aliases:\n      legacy-demo: demo\n  review:\n    max_rounds: 3\n",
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

  const loaded = p5.readLinkedIssueRows({
    path: sb.ledger,
    repo: "demo",
    prRef: "PR-77",
    linkedIssues: ["github.com/org/demo#42"],
    aliases: new Map([["legacy-demo", "demo"]]),
    strict: true,
  });
  assert.deepEqual(
    [loaded.issues.length, loaded.issues[0]?.row.run_id, loaded.issues[0]?.ref],
    [1, "iss-r1", "github.com/org/demo#42"],
  );
  assert.deepEqual(Object.keys(loaded.issues[0] ?? {}), ["at", "ref", "row"]);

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
  const opts: ReviewOptions = {
    max_rounds: 3,
    stop_on_regression: true,
    block_followups_before_cap: false,
    after_cap_blocking: ["regression-vs-base", "security", "data-loss"],
  };
  assert.equal(
    p5.validateLinkedResolutions({
      turn: { ref: "PR-77", row: turnRow },
      runs: ["iss-r1"],
      linked: loaded,
      options: opts,
      retry: () => "retry",
    }),
    undefined,
  );
  const badOther = p5.validateLinkedResolutions({
    turn: { ref: "PR-77", row: turnRow },
    runs: ["other-r1"],
    linked: loaded,
    options: opts,
    retry: () => "retry",
  });
  assert.ok(typeof badOther === "string" && badOther.includes("--resolves other-r1"));

  const res = runTs(
    rnd("PR-77", "pr-r1", "clean", repo.base, repo.head, "ev-pr", [
      "--resolves",
      "iss-r1",
      "--now",
      "2026-12-25T10:05:00Z",
    ]),
    repo.cwd,
    sb,
    { linkedIssues: ["github.com/org/demo#42"] },
  );
  assert.equal(res.rc, 0, res.stdout);
  assert.deepEqual(readRows(sb.ledger).at(-1)?.resolves, ["iss-r1"]);
});

void test("P7b cap-recovery and default or explicitly disabled cap replacement", () => {
  assert.equal(DEFAULT_EMIT_REPLACEMENT, true);
  const repo = makeRepo("p7b-recovery");
  repo.git("checkout", "-b", "main-move", repo.base);
  writeFileSync(join(repo.cwd, "app.ts"), "line1-main\nline2\nline3\nline4\nline5\n");
  repo.git("add", ".");
  repo.git("commit", "-m", "main-conflict");
  const newBase = repo.git("rev-parse", "HEAD");
  writeFileSync(join(repo.cwd, "app.ts"), "line1-resolved\nline2\nline3\nline4\nline5\n");
  repo.git("add", ".");
  repo.git("commit", "-m", "conflict-only");
  const headB = repo.git("rev-parse", "HEAD");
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
  assert.deepEqual(
    [
      p5.evaluateNodeCapRecovery(git, { ...baseIn, head: headB }).kind,
      p5.evaluateNodeCapRecovery(git, { ...baseIn, head: headC }).kind,
    ],
    ["b", "c"],
  );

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
  const range = { base: repo.base, head: repo.head };
  const ctx = {
    a: {},
    root: repo.cwd,
    repo: "demo",
    ref: "PR-9",
    resolveFamily: (m: unknown) => (m === "m1" || m === "m2" ? "fam-a" : "fam-b"),
  };
  const claim = {
    selection: "sel-1",
    workerRun: "w-cross",
    now: "2026-12-25T10:10:00+00:00",
    implementerModel: "m1",
    reviewerModel: "m3",
  };
  const enabled = p5.evaluateNodeCapReplacement({ caps, rounds }, range, ctx, claim);
  assert.equal(enabled.projection.state, "fallback-open");
  assert.equal(enabled.dispatch.kind, "bound");
  assert.equal(enabled.dispatch.row?.replaces_worker_run, "w-same");
  const rep = p5.evaluateNodeCapReplacement(
    { caps, rounds },
    range,
    { ...ctx, emitReplacement: false },
    claim,
  );
  assert.deepEqual(
    [
      rep.projection.state,
      rep.dispatch.kind,
      rep.dispatch.kind === "rejected" ? rep.dispatch.code : "",
    ],
    ["fallback-open", "rejected", "rollout-disabled"],
  );
});

void test("Check #62 write guard: every Defer leaves 0 output, unmutated ns, 0 writes, and 0 lockfiles", () => {
  const repo = makeRepo("p5-defers");
  const prior = `${JSON.stringify({ event: "review-round", repo: "demo", ref: "PR-1", run_id: "r1", role: "reviewer", result: "findings", finding_classes: { security: 1 }, base: repo.base, head: repo.head, dirty: false, ts: "2026-12-25T09:00:00+00:00" })}\n`;
  const cases: readonly [string, readonly string[], string?, string?][] = [
    ["idempotency-key", ["--ref", "PR-1", "--cap", "--idempotency-key", "k1"]],
    ["adjudicate", ["--ref", "PR-1", "--run-id", "r1", "--result", "clean", "--adjudicate"]],
    [
      "non-local-cap-ref",
      ["--ref", "github.com/acme/demo#1", "--cap"],
      "preferences:\n  review:\n    max_rounds: 1\n",
    ],
    ["brief", ["--ref", "PR-1", "--brief"]],
    ["text-only", ["--ref", "PR-1", "--text-only"]],
    ["land", ["--ref", "PR-1", "--run-id", "r1", "--land", "--adapter", "github"]],
    [
      "merge-from-land",
      rnd("PR-1", "r2", "clean", repo.base, repo.head2, "ev2", [
        "--merge-from",
        repo.head,
        "--land",
        "--adapter",
        "github",
      ]),
      "preferences:\n  review:\n    max_rounds: 3\n",
      prior,
    ],
  ];
  for (const [label, argv, assets, seed] of cases) {
    const sb = makeSandbox(`defer-${label}`, assets);
    if (seed !== undefined) writeFileSync(sb.ledger, seed);
    const ns = parseNs([...argv, "--repo-dir", repo.cwd, "--ledger", sb.ledger], repo.cwd, sb.home);
    const [snap, out] = [JSON.stringify(ns), [] as string[]];
    assert.throws(
      () =>
        runReviewRound(
          ns,
          p5.nodeRoundCapPorts(ns, { env: sb.env, cwd: repo.cwd, print: (l) => out.push(l) }),
        ),
      Defer,
      label,
    );
    assert.deepEqual(
      [out, JSON.stringify(ns), readFileSync(sb.ledger, "utf8")],
      [[], snap, seed ?? ""],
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
