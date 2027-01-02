// Differential parity tests (`AO_ALLOW_PYTHON=0` vs Python) for `shadow_match` advisory flushing
// on `review-round` early-exit paths (`rc=1`, `rc=3`, thrown errors, `--cap`, correction cycles).
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { PyValueError } from "../landing/forge/errors.ts";
import { makeBox, makeRepo, NOW, pinUuid, runPython } from "./cra5a-fixtures.process.test.ts";
import { recordReview, type RecordInput, type RecordPorts } from "./record-review.ts";
import { Defer } from "./report-text.ts";
import { runReviewRoundCommand } from "./review-round-cli.ts";
import { SkillVersionHold } from "./review-round.ts";

const CANON = "github.com/acme/widget#42";
const URL_REF = "https://github.com/acme/widget/pull/42";
const PROOF = {
  version: 1,
  kind: "pr",
  authority: "github.com",
  repo_path: "acme/widget",
  item_id: "42",
  proof: { fetch: "github.com/acme/widget" },
};
const CORRECTION_OPTS =
  '{"max_rounds": 1, "on_cap": "final-review", "post_cap_fix_review": "once"}';

function runParity(
  t: TestContext,
  opts: {
    policy?: string;
    targetPolicy?: string;
    staleHead?: boolean;
    seed: readonly object[];
    args: readonly string[];
  },
) {
  pinUuid(t);
  const { cwd, base, git } = makeRepo();
  if (opts.policy !== undefined) {
    writeFileSync(join(cwd, "AGENTS.md"), opts.policy);
    git("add", "AGENTS.md");
    git("commit", "-m", "policy");
  }
  const latestHead = git("rev-parse", "HEAD");
  if (opts.targetPolicy !== undefined) {
    git("checkout", "-b", "target-branch", base);
    writeFileSync(join(cwd, "AGENTS.md"), opts.targetPolicy);
    git("add", "AGENTS.md");
    git("commit", "-m", "target-policy");
    const tip = git("rev-parse", "HEAD");
    git("checkout", "main");
    git("update-ref", "refs/remotes/origin/main", tip);
    git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  } else if (opts.staleHead === true) {
    git("update-ref", "refs/remotes/origin/main", latestHead);
    git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  } else {
    git("update-ref", "refs/remotes/origin/main", base);
    git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  }
  const expand = (s: string) => (s === "<BASE>" ? base : s === "<HEAD>" ? latestHead : s);
  const seedText = opts.seed.map((r) => JSON.stringify(r) + "\n").join("");
  const { env, assets, tsLedger } = makeBox(
    "providers:\n  alpha:\n    models: [m1, m2]\n",
    seedText,
  );
  const argv = [
    ...opts.args.map(expand),
    "--repo-dir",
    cwd,
    "--assets",
    assets,
    "--ledger",
    tsLedger,
    "--now",
    NOW,
  ];
  const py = runPython(cwd, argv, env);
  const pyAfter = readFileSync(tsLedger, "utf8");
  writeFileSync(tsLedger, seedText);
  const ts = runReviewRoundCommand(argv, { cwd, env: { ...env, AO_ALLOW_PYTHON: "0" } });
  const tsAfter = readFileSync(tsLedger, "utf8");
  assert.equal(ts.status, "handled", JSON.stringify({ py, ts }));
  assert.equal(ts.exitCode, py.rc, JSON.stringify({ py, ts }));
  assert.equal(ts.stdout, py.stdout);
  assert.equal(ts.stderr, py.stderr);
  assert.equal(tsAfter, seedText, "early exit must write 0 ledger rows");
  assert.equal(pyAfter, seedText, "python oracle must write 0 ledger rows");
  return { py, ts, base, head: latestHead };
}

void test("ord=1695 shape: staleHead rc=1 flushes (author) advisory before PR freshness action", (t) => {
  const { ts } = runParity(t, {
    policy: `## Orchestration\n- Repo-name: widget\n- Review-options: ${CORRECTION_OPTS}\n`,
    staleHead: true,
    seed: [
      {
        event: "self-review",
        repo: "widget",
        ref: CANON,
        run_id: "s1",
        ref_identity: PROOF,
        ts: "2026-12-26T09:00:00Z",
      },
    ],
    args: [
      "--ref",
      URL_REF,
      "--run-id",
      "r1",
      "--result",
      "clean",
      "--base",
      "<BASE>",
      "--head",
      "<HEAD>",
      "--evidence",
      "ev",
      "--resolves",
      "r0",
    ],
  });
  const adv = "advisory: github.com/acme/widget#42 (author) current=distinct shadow=same";
  const act = "action: local checkout cannot establish PR freshness;";
  assert.ok(ts.stdout.includes(adv), ts.stdout);
  assert.ok(ts.stdout.includes(act), ts.stdout);
  assert.ok(ts.stdout.indexOf(adv) < ts.stdout.indexOf(act), ts.stdout);
});

void test("ord=1695 exact local-slug shape: warning -> (author) advisory -> PR freshness action", (t) => {
  pinUuid(t);
  const { cwd, base, git } = makeRepo();
  writeFileSync(
    join(cwd, "AGENTS.md"),
    `## Orchestration\n- Repo-name: widget\n- Review-options: {"max_rounds": 2, "on_cap": "final-review", "post_cap_fix_review": "once"}\n`,
  );
  git("add", "AGENTS.md");
  git("commit", "-m", "policy");
  const head1 = git("rev-parse", "HEAD");
  writeFileSync(join(cwd, "a.txt"), "3\n");
  git("add", "a.txt");
  git("commit", "-m", "delta");
  const head2 = git("rev-parse", "HEAD");
  git("update-ref", "refs/remotes/origin/main", head2);
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");

  const slug = "local-slug-len24-no-hash";
  const seedText = [
    {
      event: "review-round",
      repo: "widget",
      ref: slug,
      run_id: "r1",
      base,
      head: head1,
      dirty: false,
      result: "findings",
      finding_classes: { bug: 1 },
      provider: "openai",
      model: "gpt-6-2-sol",
      effort: "high",
      implementer: "gemini-4-neon",
      ref_identity: { version: 1, kind: "local", namespace: "widget", local_id: slug },
      ts: "2026-12-26T09:00:00Z",
    },
    {
      event: "select",
      role: "implementer",
      repo: "other-project",
      ref: slug,
      run_id: "sel-other",
      worker_run: "impl-other",
      ref_identity: { version: 1, kind: "local", namespace: "other-project", local_id: slug },
      ts: "2026-12-26T09:01:00Z",
    },
  ]
    .map((r) => JSON.stringify(r) + "\n")
    .join("");
  const { env, assets, tsLedger } = makeBox(
    "providers:\n  openai:\n    models: [gpt-6-2-sol]\n  google:\n    models: [gemini-4-neon]\n",
    seedText,
  );
  const argv = [
    "--repo-dir",
    cwd,
    "--repo-name",
    "widget",
    "--ref",
    slug,
    "--run-id",
    "r2",
    "--base",
    base,
    "--head",
    head2,
    "--delta-from",
    head1,
    "--resolves",
    "r1",
    "--result",
    "clean",
    "--reviewer",
    "openai:gpt-6-2-sol@high",
    "--implementer",
    "google:gemini-4-neon@high",
    "--evidence",
    "ev",
    "--assets",
    assets,
    "--ledger",
    tsLedger,
    "--now",
    NOW,
  ];
  const py = runPython(cwd, argv, env);
  writeFileSync(tsLedger, seedText);
  const ts = runReviewRoundCommand(argv, { cwd, env: { ...env, AO_ALLOW_PYTHON: "0" } });
  assert.equal(ts.status, "handled", JSON.stringify({ py, ts }));
  assert.equal(ts.exitCode, 1);
  assert.equal(ts.exitCode, py.rc);
  assert.equal(ts.stdout, py.stdout);
  assert.equal(ts.stderr, py.stderr);
  assert.equal(readFileSync(tsLedger, "utf8"), seedText, "0 ledger writes");
  const lines = ts.stdout.trim().split("\n");
  assert.equal(lines.length, 3, ts.stdout);
  assert.equal(
    lines[0]?.startsWith("warning: head already in target main of origin;"),
    true,
    lines[0],
  );
  assert.equal(lines[1], `advisory: ${slug} (author) current=distinct shadow=same`);
  assert.equal(
    lines[2]?.startsWith("action: local checkout cannot establish PR freshness;"),
    true,
    lines[2],
  );
});

void test("review-round --cap SkillVersionHold rc=3 flushes (cap) advisory before hold action", (t) => {
  const { ts } = runParity(t, {
    targetPolicy: "## Orchestration\n- Repo-name: widget\n- Skill-version: 999.0.0\n",
    seed: [
      {
        event: "review-round",
        repo: "widget",
        ref: CANON,
        run_id: "r0",
        result: "findings",
        ref_identity: PROOF,
        ts: "2026-12-26T09:00:00Z",
      },
    ],
    args: ["--cap", "--ref", URL_REF],
  });
  const adv = "advisory: github.com/acme/widget#42 (cap) current=distinct shadow=same";
  const act = "action: hold review-round;";
  assert.ok(ts.stdout.includes(adv), ts.stdout);
  assert.ok(ts.stdout.includes(act), ts.stdout);
  assert.ok(ts.stdout.indexOf(adv) < ts.stdout.indexOf(act), ts.stdout);
});

void test("review-round thrown PyValueError rc=1 flushes (review-round) advisory before action", (t) => {
  const { ts } = runParity(t, {
    seed: [
      {
        event: "review-round",
        repo: "widget",
        ref: CANON,
        run_id: "r0",
        result: "findings",
        adjudication_ids: ["adj-missing"],
        ref_identity: PROOF,
        ts: "2026-12-26T09:00:00Z",
      },
    ],
    args: [
      "--ref",
      URL_REF,
      "--run-id",
      "r1",
      "--result",
      "clean",
      "--base",
      "<BASE>",
      "--head",
      "<HEAD>",
      "--evidence",
      "ev",
    ],
  });
  const adv = "advisory: github.com/acme/widget#42 (review-round) current=distinct shadow=same";
  assert.equal(ts.exitCode, 1);
  assert.ok(ts.stdout.includes(adv), ts.stdout);
  assert.ok(ts.stdout.includes("action: "), ts.stdout);
  assert.ok(ts.stdout.indexOf(adv) < ts.stdout.indexOf("action: "), ts.stdout);
});

void test("review-round --cap staleHead rc=1 flushes (cap) advisory before PR freshness action", (t) => {
  const { ts } = runParity(t, {
    policy: `## Orchestration\n- Repo-name: widget\n- Review-options: ${CORRECTION_OPTS}\n`,
    staleHead: true,
    seed: [
      {
        event: "review-round",
        repo: "widget",
        ref: CANON,
        run_id: "r0",
        result: "findings",
        ref_identity: PROOF,
        ts: "2026-12-26T09:00:00Z",
      },
    ],
    args: ["--cap", "--ref", URL_REF, "--base", "<BASE>", "--head", "<HEAD>"],
  });
  const adv = "advisory: github.com/acme/widget#42 (cap) current=distinct shadow=same";
  const act = "action: local checkout cannot establish PR freshness;";
  assert.ok(ts.stdout.includes(adv), ts.stdout);
  assert.ok(ts.stdout.includes(act), ts.stdout);
  assert.ok(ts.stdout.indexOf(adv) < ts.stdout.indexOf(act), ts.stdout);
});

void test("negative control: no advisory line when shadow_match emits no discrepancy", (t) => {
  const { ts } = runParity(t, {
    policy: `## Orchestration\n- Repo-name: widget\n- Review-options: ${CORRECTION_OPTS}\n`,
    staleHead: true,
    seed: [
      {
        event: "self-review",
        repo: "widget",
        ref: CANON,
        run_id: "s1",
        ref_identity: PROOF,
        ts: "2026-12-26T09:00:00Z",
      },
    ],
    args: [
      "--ref",
      CANON,
      "--run-id",
      "r1",
      "--result",
      "clean",
      "--base",
      "<BASE>",
      "--head",
      "<HEAD>",
      "--evidence",
      "ev",
      "--resolves",
      "r0",
    ],
  });
  assert.equal(ts.exitCode, 1);
  assert.ok(!ts.stdout.includes("advisory:"), ts.stdout);
  assert.ok(ts.stdout.includes("action: local checkout cannot establish PR freshness;"), ts.stdout);
});

void test("recordReview flushes accepted() on non-deferral throws and skips it on Defer", () => {
  const { tsLedger } = makeBox("", "");
  const baseInput: RecordInput = {
    path: tsLedger,
    record: { event: "review-round", repo: "widget", ref: CANON, run_id: "r1" },
    now: NOW,
    selfLimit: 2,
    aliases: new Map(),
    options: {},
    adjudicate: false,
    coordinates: {},
  };
  for (const [label, err, expectFlush] of [
    ["PyValueError", new PyValueError("boom"), true],
    ["SkillVersionHold", new SkillVersionHold("upgrade"), true],
    ["Defer", new Defer("defer to python"), false],
  ] as const) {
    let flushed = 0;
    const write = Object.assign(() => undefined, { check: () => undefined });
    const ports = {
      realpath: (p: string) => p,
      makedirs: () => undefined,
      refresh: () => undefined,
      checkoutIdentity: () => ["widget"],
      refRows: () => [],
      entries: () => {
        throw err;
      },
      adjudicationHistory: () => [],
      shadowMatch: () => true,
      accepted: () => {
        flushed++;
      },
      write,
    } as unknown as RecordPorts;
    assert.throws(() => recordReview(baseInput, ports));
    assert.equal(flushed, expectFlush ? 1 : 0, label);
  }
});
