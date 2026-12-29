// Differential tests (native TS vs Python `orch.py review-round`) for GitHub mixed hyphenated
// spellings (Groups A, B, C), R1 `kind: "unknown"` + `proof.fetch` vs URL, and safety guards.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { makeBox, makeRepo, NOW, pinUuid, runPython } from "./cra5a-fixtures.process.test.ts";
import { matchGhShorthand } from "./mixed-github-hyphen.ts";
import { Defer } from "./report-text.ts";
import { runReviewRoundCommand } from "./review-round-cli.ts";
import { admitRound } from "./round-admission.ts";
import { asPyRow, scopeScanner } from "./round-scope.ts";

type Mode = "round" | "cap" | "self" | "delta" | "resolves";
type Obj = Record<string, unknown>;
type CaseOpts = {
  remote: string;
  extraRemotes?: readonly [string, string][];
  assets?: string;
  maxRounds?: number;
  agentsMd?: string;
  omitRepoDir?: boolean;
  seed: readonly object[];
  reqRef: string;
  runId?: string;
  modes: readonly Mode[];
};

const GH = "https://github.com/acme/widget.git";
const FG = "https://forge.example/acme/widget.git";
const MIXED = "mixed review ref spellings";
const TRANSFER = "repo_transfers needs Python";
const mkId = (a: string, p: string, i: string, k: string, route?: string): Obj => ({
  version: 1,
  kind: k,
  authority: a,
  repo_path: p,
  item_id: i,
  proof: { fetch: `${a}/${p}`, ...(route === undefined ? {} : { route }) },
});
const ghId = (p: string, i: string, r?: string) => mkId("github.com", p, i, "pr", r);
const ghUnk = (p: string, i: string) => mkId("github.com", p, i, "unknown");
const fgId = (a: string, p: string, i: string) => mkId(a, p, i, "unknown");
const unvId = (claim: string, item: string): Obj => ({
  version: 1,
  kind: "unverified",
  item_kind: "unknown",
  item_id: item,
  claim,
});
const row = (event: string, ref: string, extra: Obj = {}) => ({
  event,
  repo: "widget",
  ref,
  ts: "2026-12-26T09:00:00Z",
  ...extra,
});
const implRow = (ref: string, extra: Obj = {}) =>
  row("implementation", ref, { base: "<BASE>", head: "<HEAD>", ...extra });
const roundRow = (ref: string, extra: Obj = {}) =>
  row("review-round", ref, {
    run_id: "r1",
    result: "findings",
    base: "<BASE>",
    head: "<HEAD>",
    dirty: false,
    ...extra,
  });

const TS_LINEAGE_NOTICES = new Set([
  "lineage: v1 r1 without cross-PR lineage (AO_NO_DAEMON=1 turns lineage off)",
  "certified blobs not recorded (the round's reviews could not be read); the round stands and its blobs stay uncertified; check or rebuild the state store, and a later clean round certifies them",
]);
const stripLineage = (s: string) => {
  const lines = s.split("\n").filter((l) => l !== "" && !TS_LINEAGE_NOTICES.has(l));
  return lines.length === 0 ? "" : lines.join("\n") + "\n";
};
const stripKeys = (jsonl: string) =>
  jsonl
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => {
      const { idempotency_key: _k, ...rest } = JSON.parse(l) as Obj;
      return JSON.stringify(rest);
    })
    .join("\n");
const modeArgs = (mode: Mode, base: string, head: string, runId: string) => {
  if (mode === "cap") return ["--cap"];
  if (mode === "self") return ["--self", "--run-id", "s2"];
  const full = [
    "--run-id",
    runId,
    "--result",
    "clean",
    "--base",
    base,
    "--head",
    head,
    "--evidence",
    "ev",
  ];
  if (mode === "delta") return [...full, "--delta-from", base];
  if (mode === "resolves") return [...full, "--resolves", "r0"];
  return full;
};

function runDiff(t: TestContext, opts: CaseOpts) {
  pinUuid(t);
  const { cwd, base, head, git } = makeRepo({
    remote: opts.remote,
    ...(opts.extraRemotes === undefined ? {} : { extraRemotes: opts.extraRemotes }),
  });
  let effHead = head;
  if (opts.agentsMd !== undefined) {
    writeFileSync(join(cwd, "AGENTS.md"), opts.agentsMd);
    git("add", "AGENTS.md");
    git("commit", "-m", "policy");
    git("update-ref", "refs/remotes/origin/main", git("rev-parse", "HEAD"));
    writeFileSync(join(cwd, "change.txt"), "c\n");
    git("add", "change.txt");
    git("commit", "-m", "change");
    effHead = git("rev-parse", "HEAD");
  }
  const assetsText =
    opts.assets ??
    `preferences:\n  review:\n    max_rounds: ${opts.maxRounds ?? 3}\n    on_cap: ask\n`;
  const seedText =
    opts.seed
      .map((r) =>
        JSON.stringify(r)
          .replaceAll('"<BASE>"', JSON.stringify(base))
          .replaceAll('"<HEAD>"', JSON.stringify(effHead)),
      )
      .join("\n") + "\n";
  const { env, assets, tsLedger } = makeBox(assetsText, seedText);
  const out = new Map<
    Mode,
    {
      py: ReturnType<typeof runPython>;
      pyLedger: string;
      ts: ReturnType<typeof runReviewRoundCommand>;
      tsLedger: string;
      before: string;
    }
  >();
  for (const mode of opts.modes) {
    writeFileSync(tsLedger, seedText);
    const loc = opts.omitRepoDir === true ? ["--repo-name", "widget"] : ["--repo-dir", cwd];
    const argv = [
      "--ref",
      opts.reqRef,
      ...modeArgs(mode, base, effHead, opts.runId ?? "r2"),
      ...loc,
      "--assets",
      assets,
      "--ledger",
      tsLedger,
      "--now",
      NOW,
    ];
    const py = runPython(cwd, argv, env);
    const pyLedger = readFileSync(tsLedger, "utf8");
    writeFileSync(tsLedger, seedText);
    const ts = runReviewRoundCommand(argv, { cwd, env: { ...env, AO_ALLOW_PYTHON: "0" } });
    out.set(mode, { py, pyLedger, ts, tsLedger: readFileSync(tsLedger, "utf8"), before: seedText });
  }
  return out;
}

function expectParity(
  t: TestContext,
  opts: CaseOpts,
  check?: (mode: Mode, pyOut: string, pyRc: number, pyErr: string) => void,
) {
  for (const [mode, r] of runDiff(t, opts)) {
    assert.equal(r.ts.status, "handled", `[${mode}] expected handled, got ${JSON.stringify(r.ts)}`);
    assert.equal(r.ts.exitCode, r.py.rc, `[${mode}] exitCode: ${r.ts.stdout} vs ${r.py.stdout}`);
    assert.equal(r.ts.stdout, r.py.stdout, `[${mode}] stdout mismatch`);
    assert.equal(stripLineage(r.ts.stderr), r.py.stderr, `[${mode}] stderr mismatch`);
    assert.equal(stripKeys(r.tsLedger), stripKeys(r.pyLedger), `[${mode}] ledger mismatch`);
    check?.(mode, r.py.stdout, r.py.rc, r.py.stderr);
  }
}

function expectDefer(t: TestContext, opts: CaseOpts, reason: string) {
  for (const [mode, r] of runDiff(t, opts)) {
    assert.deepEqual(
      r.ts,
      { status: "defer", reason },
      `[${mode}] expected defer(${reason}), got ${JSON.stringify(r.ts)} (py: rc=${r.py.rc})`,
    );
    assert.equal(r.tsLedger, r.before, `[${mode}] zero-write control failed on defer`);
  }
}

const expectHold = (_m: Mode, out: string, rc: number) => {
  assert.equal(rc, 3, out);
  assert.ok(out.includes("hold review; inspect identity with orch.py correct-identity"), out);
};
const gh = (
  seed: readonly object[],
  reqRef: string,
  modes: readonly Mode[],
  extra: Partial<CaseOpts> = {},
): CaseOpts => ({ remote: GH, seed, reqRef, modes, ...extra });

// --- Group A: --ref github.com/owner/repo#N + prior dispatch-check/select-floor/select/friction/impl ---

void test("Group A: prior dispatch-check/select-floor/friction/impl hyphen slugs match Python", (t) => {
  const id = ghId("acme/widget", "42");
  const unvFull = unvId("github.com-acme-widget", "42");
  const unvShort = unvId("acme-widget", "42");
  const seeds = [
    [
      row("dispatch-check", "github.com-acme-widget#42", { ref_identity: id }),
      row("select-floor", "github.com-acme-widget#42", { ref_identity: id }),
      row("friction", "github.com-acme-widget#42"),
      implRow("github.com-acme-widget#42"),
    ],
    [
      row("dispatch-check", "acme-widget#42", { ref_identity: unvShort }),
      row("select-floor", "acme-widget#42", { ref_identity: unvShort }),
      row("select", "acme-widget#42", { ref_identity: unvShort, role: "reviewer", run_id: "s1" }),
      implRow("acme-widget#42", { ref_identity: unvShort }),
    ],
    [
      row("dispatch-check", "github.com-acme-widget#42", { ref_identity: unvFull }),
      row("select-floor", "github.com-acme-widget#42"),
      row("friction", "acme-widget#42"),
    ],
  ];
  for (const seed of seeds) {
    expectParity(t, gh(seed, "github.com/acme/widget#42", ["round", "self"]), (m, out, rc) => {
      assert.equal(rc, 0, out);
      if (m === "round") assert.ok(out.includes("round: 1/3"), out);
    });
  }
  // Ordinal 2420 shape: invalid target Review-options in AGENTS.md matches Python warning + rc=0.
  const agentsMd =
    '## Orchestration\n- Repo-name: widget\n- Review-options: {"max_rounds":"bad"}\n';
  const s2420 = [
    row("dispatch-check", "github.com-acme-widget#42"),
    row("select-floor", "acme-widget#42", { ref_identity: unvShort }),
  ];
  expectParity(
    t,
    gh(s2420, "github.com/acme/widget#42", ["round"], { agentsMd }),
    (_m, o, r, e) => {
      assert.equal(r, 0, o);
      assert.ok((o + e).includes("repair Review-options in repo policy"), o + e);
    },
  );
});

void test("Group A: prior unverified owner-repo#N review-round/select/cap matches rc=0, rc=1, rc=3", (t) => {
  const unvShort = unvId("acme-widget", "42");
  const reqRef = "github.com/acme/widget#42";
  const roundSeed = [roundRow("acme-widget#42", { ref_identity: unvShort })];
  // rc=0 below cap (display bumped via lowerDisplayCount + 1, not merged into earlier).
  expectParity(t, gh(roundSeed, reqRef, ["round", "self"]), (m, out, rc) => {
    assert.equal(rc, 0, out);
    if (m === "round")
      assert.ok(out.includes("round: 2/3") && !out.includes("counterexample"), out);
  });
  // rc=1 on --delta-from, moved run_id, and --resolves with implementer select row.
  const implSel = [
    row("select", "acme-widget#42", {
      ref_identity: unvShort,
      role: "implementer",
      run_id: "s1",
      worker_run: "r2",
    }),
  ];
  const rc1Cases: readonly [CaseOpts, string][] = [
    [gh(roundSeed, reqRef, ["delta"]), "first with clean-tree evidence"],
    [gh(roundSeed, reqRef, ["round"], { runId: "r1" }), "already recorded"],
    [gh(implSel, reqRef, ["resolves"]), "cannot record --resolves"],
  ];
  for (const [opts, needle] of rc1Cases) {
    expectParity(t, opts, (_m, out, rc) => {
      assert.equal(rc, 1, out);
      assert.ok(out.includes(needle), out);
    });
  }
  // rc=3 inspect identity hold at cap (maxRounds=1) and on prior review-cap.
  expectParity(t, gh(roundSeed, reqRef, ["round", "cap"], { maxRounds: 1 }), expectHold);
  const capSeed = [
    row("review-cap", "acme-widget#42", { ref_identity: unvShort, decision: "ask" }),
  ];
  expectParity(t, gh(capSeed, reqRef, ["round"]), expectHold);
});

// --- Group B: --ref short-hyphen#N + prior verified github.com/owner/repo#N (rc=0, rc=1, rc=3) ---

void test("Group B: --ref short-hyphen#N matches Python rc=0 (2240), rc=1 (2164/2166), rc=3 (2247)", (t) => {
  const id = ghId("acme/widget", "42");
  const priorMix = [
    row("select-receipt", "github.com-acme-widget#42", {
      ref_identity: id,
      role: "reviewer",
      run_id: "sr1",
    }),
    row("select", "github.com-acme-widget#42", {
      ref_identity: id,
      role: "reviewer",
      run_id: "s1",
    }),
    row("dispatch-check", "github.com-acme-widget#42", { ref_identity: id }),
    roundRow("github.com/acme/widget#42", { ref_identity: id }),
  ];
  // 2240 (rc=0 below cap), 2164/2166 (rc=1 delta), 2247 (rc=3 inspect hold at maxRounds=1).
  for (const reqRef of ["acme-widget#42", "github.com-acme-widget#42"]) {
    expectParity(t, gh(priorMix, reqRef, ["round", "self"]), (m, out, rc) => {
      assert.equal(rc, 0, out);
      if (m === "round")
        assert.ok(out.includes("round: 2/3") && !out.includes("counterexample"), out);
    });
    expectParity(t, gh(priorMix, reqRef, ["delta"]), (_m, out, rc) => {
      assert.equal(rc, 1, out);
      assert.ok(out.includes("first with clean-tree evidence"), out);
    });
    expectParity(t, gh(priorMix, reqRef, ["round", "cap", "self"], { maxRounds: 1 }), expectHold);
  }
  // --cap below cap (0/3) and moved run_id (rc=1).
  expectParity(t, gh(priorMix, "acme-widget#42", ["cap"]), (_m, out, rc) => {
    assert.equal(rc, 3, out);
    assert.ok(out.includes("(0/3)"), out);
  });
  expectParity(t, gh(priorMix, "acme-widget#42", ["round"], { runId: "r1" }), (_m, out, rc) => {
    assert.equal(rc, 1, out);
    assert.ok(out.includes("already recorded"), out);
  });
  // Hold triggers: prior review-cap, pin=true, and --repo-name without --repo-dir.
  const capRow = row("review-cap", "github.com/acme/widget#42", {
    ref_identity: id,
    decision: "ask",
  });
  const pinRow = roundRow("github.com/acme/widget#42", { ref_identity: id, pin: true });
  const baseRow = roundRow("github.com/acme/widget#42", { ref_identity: id });
  for (const opts of [
    gh([capRow], "acme-widget#42", ["round"]),
    gh([pinRow], "acme-widget#42", ["round"]),
    gh([baseRow], "acme/widget#42", ["round"], { maxRounds: 1, omitRepoDir: true }),
  ]) {
    expectParity(t, opts, expectHold);
  }
});

void test("Group B ord=2240: default assets (no max_rounds) allows round 3/3 and holds at 3 prior rounds", (t) => {
  const id = ghId("acme/widget", "42");
  const prior2 = [
    roundRow("github.com/acme/widget#42", { ref_identity: id, run_id: "r1", patch_id: "p1" }),
    roundRow("github.com/acme/widget#42", { ref_identity: id, run_id: "r2", patch_id: "p2" }),
  ];
  const o2240 = gh(prior2, "acme-widget#42", ["round"], { assets: "", runId: "r3" });
  expectParity(t, o2240, (_m, out, rc) => {
    assert.equal(rc, 0, out);
    assert.ok(
      out.includes("advisory: acme-widget#42 (checkout) current=distinct shadow=unresolved"),
      out,
    );
    assert.ok(out.includes("round: 3/3 for acme-widget#42"), out);
    assert.ok(out.includes("action: review complete"), out);
  });
  // True rc=3 hold control: 3 prior rounds hits default spend_limit=3.
  const prior3 = [
    ...prior2,
    roundRow("github.com/acme/widget#42", { ref_identity: id, run_id: "r3", patch_id: "p3" }),
  ];
  expectParity(t, gh(prior3, "acme-widget#42", ["round"], { assets: "", runId: "r4" }), expectHold);
});

// --- Group C: --ref github.com/owner/repo#N + url-cleaned proof=('fetch','route') + bare #N ---

void test("Group C: prior url-cleaned proof=('fetch','route') + friction/impl #N matches Python", (t) => {
  const urlId = ghId("acme/widget", "42", "pull");
  const unvBare = unvId("", "42");
  const urlClean = "https:-github.com-acme-widget-pull-42";
  const baseSeed = [
    row("select-receipt", urlClean, { ref_identity: urlId, role: "reviewer", run_id: "sr1" }),
    row("select", urlClean, { ref_identity: urlId, role: "reviewer", run_id: "s1" }),
    row("dispatch-check", urlClean, { ref_identity: urlId }),
    roundRow(urlClean, { ref_identity: urlId }),
  ];
  // 1795/1797/1798 shape: unverified and legacy bare #42 on friction & implementation.
  for (const extra of [
    [row("friction", "#42", { ref_identity: unvBare }), implRow("#42", { ref_identity: unvBare })],
    [row("friction", "#42"), implRow("#42")],
  ]) {
    const opts = gh([...baseSeed, ...extra], "github.com/acme/widget#42", ["round", "self"]);
    expectParity(t, opts, (m, o, r) => {
      assert.equal(r, 0, o);
      if (m === "round") assert.ok(o.includes("round: 2/3"), o);
    });
  }
  // At maxRounds=1, bare #42 is uncertain and possible_spend >= 1 -> rc=3 inspect identity.
  const cHold = [...baseSeed, implRow("#42", { ref_identity: unvBare })];
  expectParity(t, gh(cHold, "github.com/acme/widget#42", ["round"], { maxRounds: 1 }), expectHold);
});

// --- R1 follow-up from #3809: GitHub kind: "unknown" + proof.fetch vs URL /pull/42 ---

void test("R1 follow-up: GitHub kind=unknown + proof.fetch vs URL /pull/42 and canonical ref", (t) => {
  const unk = ghUnk("acme/widget", "42");
  for (const [seedRef, reqRef] of [
    ["github.com/acme/widget#42", "https://github.com/acme/widget/pull/42"],
    ["acme-widget#42", "https://github.com/acme/widget/pull/42"],
    ["github.com-acme-widget#42", "https://github.com/acme/widget/pull/42"],
    ["github.com/acme/widget#42", "github.com/acme/widget#42"],
    ["acme-widget#42", "github.com/acme/widget#42"],
  ] as const) {
    const opts = gh([roundRow(seedRef, { ref_identity: unk })], reqRef, ["round", "cap"]);
    expectParity(t, opts, (m, o) => {
      if (m === "round") assert.ok(o.includes("round: 2/3"), o);
      if (m === "cap") assert.ok(o.includes("(1/3)"), o);
    });
  }
  // Cohort contradiction prevents SAME and defers with zero writes.
  const badCohort = [
    roundRow("github.com/acme/widget#42", { ref_identity: unk }),
    row("friction", "github.com/acme/widget#42", { ref_identity: ghUnk("acme/widget", "99") }),
  ];
  expectDefer(
    t,
    gh(badCohort, "github.com/acme/widget#42", ["round"]),
    "unverified review history",
  );
});

void test("P2: foreign-project and foreign-authority contradictions do not defer proven matches", (t) => {
  const ref = "github.com/acme/widget#42";
  const base = roundRow(ref, { ref_identity: ghUnk("acme/widget", "42") });
  const otherProj = row("friction", "github.com/other/repo#42", {
    repo: "other-proj",
    ref_identity: ghUnk("other/repo", "99"),
  });
  // Cross-project guard defers (0 writes; native follow-up in #3847; Python returns rc=0, round: 2/3).
  const cross = "cross-project ref requires Python admission";
  expectDefer(t, gh([base, otherProj], ref, ["round"]), cross);
  // Distinct non-GitHub request vs GitHub candidate returns distinct before cohort checks (never merges).
  const fg = { remote: FG, seed: [base], reqRef: "forge.example/acme/widget#42" };
  expectParity(t, { ...fg, modes: ["round"] }, (_m, out, rc) => {
    assert.equal(rc, 0, out);
    assert.ok(out.includes("round: 1/3"), out);
  });
  // Direct cohort filters: foreign-project and same-project foreign-authority drop; same-project GH blocks.
  const scan = scopeScanner(ref);
  for (const r of [
    row("review-round", ref, { ref_identity: ghId("acme/widget", "42") }),
    otherProj,
    row("friction", "https://gitlab.example/acme/widget/issues/42", {
      ref_identity: mkId("gitlab.example", "acme/widget", "42", "pr", "pull"),
    }),
    row("friction", "https://github.com/acme/widget/issues/42", {
      ref_identity: ghId("acme/widget", "42", "pull"),
    }),
  ])
    scan.visit(asPyRow(r));
  const [reqHit, otherProjHit, sameProjOtherAuth, sameProjGh] = scan.hits;
  assert.ok(reqHit && otherProjHit && sameProjOtherAuth && sameProjGh);
  const q = { raw: ref, trimmed: ref, label: ref, repo: "widget" };
  const ex = (h: typeof reqHit) => ({ q, reqId: undefined, hits: [h], aliases: new Map() });
  const cc = ["github.com", "acme/widget", "42"] as const;
  assert.equal(matchGhShorthand(reqHit.source, undefined, cc, ex(otherProjHit)), "same");
  assert.equal(matchGhShorthand(reqHit.source, undefined, cc, ex(sameProjOtherAuth)), "same");
  assert.equal(matchGhShorthand(reqHit.source, undefined, cc, ex(sameProjGh)), undefined);
});

// --- Mandatory negative controls: NEVER merge distinct PRs, zero writes on defer ---

void test("Negative controls: distinct PRs, hyphen-ambiguous slugs, non-GH, 64-char, bad ref_identity", (t) => {
  const orgA = "https://github.com/org-a/repo.git";
  const orgB = "https://github.com/org-b/repo.git";
  const orgBSeed = [
    roundRow("github.com/org-b/repo#12", { ref_identity: ghUnk("org-b/repo", "12") }),
  ];
  const r1 = (_m: Mode, out: string) => assert.ok(out.includes("round: 1/3"), out);
  expectDefer(
    t,
    { remote: orgA, seed: orgBSeed, reqRef: "github.com/org-a/repo#12", modes: ["round", "cap"] },
    TRANSFER,
  );
  expectParity(
    t,
    {
      remote: orgA,
      extraRemotes: [["up", orgB]],
      seed: orgBSeed,
      reqRef: "github.com/org-a/repo#12",
      modes: ["round"],
    },
    r1,
  );
  // Hyphen-ambiguous a-b/c vs a/b-c: verified NEVER merge; legacy & exact_subject review-round DEFER.
  const ab = "https://github.com/a-b/c.git";
  const bc = "https://github.com/a/b-c.git";
  const bcUnk = [roundRow("a-b-c#12", { ref_identity: ghUnk("a/b-c", "12") })];
  expectDefer(
    t,
    { remote: ab, seed: bcUnk, reqRef: "github.com/a-b/c#12", modes: ["round"] },
    TRANSFER,
  );
  expectParity(
    t,
    {
      remote: ab,
      extraRemotes: [["twin", bc]],
      seed: bcUnk,
      reqRef: "github.com/a-b/c#12",
      modes: ["round"],
    },
    r1,
  );
  for (const seed of [
    [roundRow("github.com-a-b-c#12")],
    [roundRow("a-b-c#12")],
    [roundRow("github.com-a-b-c#12", { ref_identity: unvId("github.com-a-b-c", "12") })],
  ]) {
    expectDefer(
      t,
      { remote: ab, seed, reqRef: "github.com/a-b/c#12", modes: ["round", "cap"] },
      MIXED,
    );
  }
  // Non-GitHub forge-a vs forge-b stays distinct; non-GitHub verified vs unproven slug defers.
  const fgB = [
    roundRow("forge-b.example/org/repo#12", {
      ref_identity: fgId("forge-b.example", "org/repo", "12"),
    }),
  ];
  expectParity(
    t,
    {
      remote: "https://forge-a.example/org/repo.git",
      seed: fgB,
      reqRef: "forge-a.example/org/repo#12",
      modes: ["round"],
    },
    r1,
  );
  expectDefer(
    t,
    {
      remote: FG,
      seed: [roundRow("acme-widget#42", { ref_identity: unvId("acme-widget", "42") })],
      reqRef: "forge.example/acme/widget#42",
      modes: ["round"],
    },
    MIXED,
  );
  // 64-char truncated slug defers with zero writes.
  const longSlug = "acme/" + "a".repeat(50);
  const trunc = row("dispatch-check", `github.com-acme-${"a".repeat(50)}#42`.slice(0, 64), {
    ref_identity: unvId("x", "42"),
  });
  expectDefer(
    t,
    {
      remote: `https://github.com/${longSlug}.git`,
      seed: [trunc],
      reqRef: `github.com/${longSlug}#42`,
      modes: ["round"],
    },
    MIXED,
  );
  // Contradictory or malformed ref_identity defers with zero writes.
  for (const badId of [
    unvId("acme-widget", "99"),
    unvId("acme/widget#42", "42"),
    { version: 2, kind: "unverified", item_kind: "unknown", item_id: "42", claim: "acme-widget" },
    { ...ghId("acme/widget", "42"), proof: {} },
  ]) {
    const seed = [row("dispatch-check", "acme-widget#42", { ref_identity: badId })];
    expectDefer(t, gh(seed, "github.com/acme/widget#42", ["round"]), MIXED);
  }
});

void test("Non-review-round commands keep hasMixed=true and defer on GitHub hyphen mixes", () => {
  const { cwd, base, head } = makeRepo({ remote: GH });
  const seed =
    JSON.stringify({
      ...roundRow("github.com/acme/widget#42", { ref_identity: ghId("acme/widget", "42") }),
      base,
      head,
    }) + "\n";
  const { env, assets, tsLedger } = makeBox("", seed);
  const adm = admitRound(
    { cmd: "launch", ref: "acme-widget#42", repo_dir: cwd, assets, ledger: tsLedger, now: NOW },
    cwd,
    env,
  );
  assert.equal(adm.hasMixed("widget"), true);
  assert.throws(
    () => adm.admissionHold("widget"),
    (err: unknown) => err instanceof Defer && err.message === MIXED,
  );
});
