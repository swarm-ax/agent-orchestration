import assert from "node:assert/strict";
import { test } from "node:test";

import { makeCorrectionGit } from "../review/node-correction-authors.ts";
import { adjudicationIdentifier, deferralReason } from "../review/review-adjudicate.ts";
import { committedCandidate } from "./cap-cycle.ts";
import { capFixture, type Row } from "./cap-landing-fixture.test.ts";
import { capLandingRecovery } from "./cap-landing.ts";
import { pyJsonLoads } from "./forge/py-json.ts";
import { findings, ref } from "./full-range-fixture.process.test.ts";
import { oracle } from "./version-fixture.process.test.ts";

const VERIFIED = {
  version: 1,
  kind: "pr",
  authority: "github.com",
  repo_path: "org/demo",
  item_id: "7",
  proof: { fetch: "github.com/org/demo" },
};
const OTHER = { ...VERIFIED, item_id: "8" };
const UNVERIFIED = { version: 1, kind: "unverified", item_kind: "pr", item_id: "7", claim: "" };

/** Most ledgers store the verified identity on every row; one row sometimes contradicts it. */
function identified(rows: readonly Row[], next: () => number): Row[] {
  const stored = next() < 0.7;
  const altered = next() < 0.2 ? Math.floor(next() * rows.length) : -1;
  const wrong = next() < 0.5 ? OTHER : UNVERIFIED;
  return rows.map((row, at) => {
    if (at === altered) return { ...row, ref_identity: wrong };
    return stored ? { ...row, ref_identity: VERIFIED } : row;
  });
}

type Pick = <T>(values: readonly [T, ...T[]]) => T;
const EVENTS = [
  "select",
  "complete",
  "implementation",
  "friction",
  "retro",
  "dispatch",
  "review-round",
  "review-cap",
  "self-review",
  "merge-review-chain",
  "later-event",
] as const;
const LABELS = [
  VERIFIED.authority + "/org/demo#7",
  "github.com-org-demo#7",
  "org-demo#7",
  "demo#7",
  "PR-7",
  "foo",
  undefined,
  null,
  "github.com/org/demo#8",
] as const;
const FORK = { ...VERIFIED, repo_path: "fork/demo" };
const IDENTITIES = [undefined, null, {}, VERIFIED, OTHER, UNVERIFIED, FORK] as const;

/** Usually one row of any event whose label and stored identity are independent. */
function neighbours(first: Row, pick: Pick): Row[] {
  if (pick([true, true, false, false, false])) return [];
  const event = pick(EVENTS);
  const row: Row = { event, repo: pick(["demo", "demo", "other"]), ts: first.ts, run_id: "near" };
  const proven = pick([true, false]);
  const label = proven ? pick([LABELS[0], LABELS[1]]) : pick(LABELS);
  const identity = proven ? VERIFIED : pick(IDENTITIES);
  if (event === "review-round") Object.assign(row, first, { run_id: "near", repo: row.repo });
  if (event === "friction") row.note = "n";
  if (event === "select") Object.assign(row, { role: "reviewer", model: "beta-one" });
  if (event === "complete") row.outcome = "ok";
  if (label !== undefined) row.ref = label;
  else delete row.ref;
  if (identity !== undefined) row.ref_identity = identity;
  return [row];
}

void test("seeded cap histories agree with Python including receipts and ledger", (t) => {
  let state = Number(process.env.AO_L4_DIFF_SEED ?? 617);
  const next = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
  const pick: Pick = (values) => values[Math.floor(next() * values.length)] ?? values[0];
  const total = Number(process.env.AO_L4_DIFF_COUNT ?? 16);
  const outcomes = new Map<string, number>();
  let handled = 0;
  for (let i = 0; i < total; i++) {
    const max_rounds = pick([1, 2, 3]);
    const fx = capFixture(t, {
      max_rounds,
      round_counting: pick(["patch", "review"]),
      on_cap: pick(["final-review", "final-review", "ask"]),
      block_followups_before_cap: next() < 0.5,
      post_cap_fix_review: pick(["never", "never", "once"]),
    });
    const older = fx.head;
    const head = next() < 0.4 ? fx.commit("fix") : older;
    const rows = fx.rounds(max_rounds + pick([-1, 0, 0, 1])).map((round, at, all): Row => {
      const row: Row = { ...round, patch_id: pick(["p", "q", "r"]) };
      if (at === all.length - 1 || next() < 0.3) row.head = head;
      if (next() < 0.4) Object.assign(row, findings);
      else if (next() < 0.2)
        Object.assign(row, { result: "findings", finding_classes: { "follow-up": 1 } });
      if (next() < 0.2) Object.assign(row, { hygiene_delta: true, charge_v1: 0 });
      if (next() < 0.5) row.role = "reviewer";
      if (next() < 0.1) delete row.implementer;
      if (row.head !== older && next() < 0.3) row.delta_from = older;
      if (at > 0 && next() < 0.5) row.resolves = all.slice(0, at).map((r) => r.run_id);
      return row;
    });
    const runs = rows.map((r) => r.run_id);
    if (rows.length > 0 && next() < 0.25) rows.push({ ...pick(rows as [Row]), patch_id: "z" });
    if (next() < 0.6) {
      const decision = pick(["final-review", "final-review", "close-and-redesign", "ask"]);
      const slot = fx.cap({ head, decision, ...(next() < 0.25 ? { cap_v1: 1 } : {}) });
      if (next() < 0.7) slot.worker_run = "final";
      if (next() < 0.1) slot.base = older;
      rows.push(slot);
      if (next() < 0.8) {
        const cap_decision = pick(["land", "land", "land", "close-and-redesign"]);
        const final: Row = { ...fx.first, head, run_id: "final", implementer: "alpha" };
        Object.assign(final, { cap_decision, role: "reviewer" });
        if (cap_decision !== "land") Object.assign(final, findings);
        if (next() < 0.5) final.resolves = runs;
        rows.push(final);
      }
      if (next() < 0.2) rows.push({ ...fx.first, head, run_id: "after", implementer: "alpha" });
    }
    const evidence = identified(rows, next);
    evidence.splice(Math.floor(next() * (evidence.length + 1)), 0, ...neighbours(fx.first, pick));
    const moved = next();
    if (moved < 0.12) fx.commit("late");
    let base = fx.base;
    if (moved > 0.9) {
      fx.git("checkout", "-q", "--detach", fx.base);
      base = fx.commit("upstream");
      fx.git("cherry-pick", fx.base + ".." + head);
    }
    const { reason, py } = fx.compare(evidence, base);
    const outcome = reason ?? "exit " + String(py.exitCode);
    outcomes.set(outcome, (outcomes.get(outcome) ?? 0) + 1);
    if (reason === null) handled++;
  }
  t.diagnostic(JSON.stringify(Object.fromEntries(outcomes)));
  assert.ok(handled >= total / 4, JSON.stringify([...outcomes]));
});

// Exercise the cap reader independently of the ordinary range reader's earlier admission.
// Both read one immutable snapshot. A match only projects the limit run, a mismatch retains
// the original row and reports its reason. Neither binding may stage, write, or take a lock.
void test("limit candidates and adjudication links match Python's cap snapshot", (t) => {
  const fx = capFixture(t, { max_rounds: 1 });
  const { repo, base, head, env, ledger } = fx;
  const tree = fx.git("rev-parse", "HEAD^{tree}");
  const row = { ...fx.first, role: "reviewer", dirty: true, head: tree, candidate_parent: base };
  const staged = oracle(
    'out = load("orch_review_candidate")._manifest(*data, committed=True)[2]',
    [repo, base, head],
    env,
  );
  const manifest = oracle(
    'out = load("orch_review_manifest").committed_manifest(*data)',
    [repo, base, head],
    env,
  );
  const item = { finding_id: "f", original_class: "security", original_reach: "local" };
  const data = {
    ...item,
    actor_role: "orchestrator",
    adjudicated_class: "follow-up",
    round_run_id: "one",
  };
  const id = adjudicationIdentifier(data, fx.first);
  const event = { event: "ReviewFindingAdjudicated", data: { ...data, adjudication_id: id } };
  const linked = { ...fx.first, items: [item], adjudication_ids: [id] };
  const cases = [
    [event, linked],
    [linked],
    [{ ...event, data: { ...event.data, finding_id: "other" } }, linked],
    ...[
      {},
      { candidate_parent: head },
      { candidate_parent: tree },
      { head: base },
      { candidate_sha256: "bad" },
      { dirty: false },
      { base: head },
      { candidate_manifest_sha256: manifest },
    ].map((extra) => [{ ...row, candidate_sha256: staged, ...extra }]),
    ...[
      {},
      { head },
      { candidate_manifest_sha256: "bad" },
      { dirty: false },
      { candidate_manifest_sha256: "0".repeat(64) },
    ].map((extra) => [{ ...row, head: base, candidate_manifest_sha256: manifest, ...extra }]),
  ];
  const options = {
    max_rounds: 1,
    round_counting: "review",
    on_cap: "final-review",
    post_cap_fix_review: "never",
  };
  const a = { cmd: "land-check", base, head, ref, ledger };
  const expected = oracle(
    `
from types import SimpleNamespace as NS
from contextlib import redirect_stdout
import io, pathlib
repo, args, options, cases = data
path = pathlib.Path(args["ledger"])
pre = NS(repo_dir=repo, gate=NS(hold=lambda *args, **kw: 3))
policy = NS(repo="demo", ref=args["ref"], assets={}, ledger_path=path, options=options)
out = []
for rows in cases:
    path.write_text("".join(json.dumps(r)+"\\n" for r in rows))
    a = NS(**args)
    buf = io.StringIO()
    try:
        with redirect_stdout(buf):
            stop, retry, _ = load("orch_review_cap").landing_recovery(core, a, pre, policy, list(enumerate(rows)))
        out.append([stop, retry, getattr(a, "_limit_run", None), buf.getvalue().splitlines()])
    except ValueError:
        out.append("defer")
`,
    [repo, a, options, cases],
    env,
  );
  const git = makeCorrectionGit(repo, env);
  const actual = cases.map((rows) => {
    const args: Row = { ...a };
    const lines: string[] = [];
    const rc = {
      a: args,
      git,
      o: { env },
      entries: rows.map((r, i) => [i, pyJsonLoads(JSON.stringify(r))]),
      pre: { repoDir: repo, gate: { hold: () => 3 } },
      pol: {
        ledgerPath: ledger,
        lp: { repo: "demo", ref, aliases: new Map(), approvalAssets: new Map(), options },
      },
    } as unknown as Parameters<typeof capLandingRecovery>[0];
    try {
      const cap = capLandingRecovery(rc, (line) => lines.push(line));
      return [cap.stopped, cap.recovery, args._limit_run ?? null, lines];
    } catch (error) {
      if (deferralReason(error) !== undefined) return "defer";
      throw error;
    }
  });
  assert.deepEqual(actual, expected);
});

// Count parent headers on the commit, including parents hidden by a shallow checkout.
void test("only one parent binds a staged tree at the cap", (t) => {
  const fx = capFixture(t);
  const tree = fx.git("rev-parse", "HEAD^{tree}");
  const second = fx.git("commit-tree", tree, "-p", fx.base, "-m", "sibling");
  const merge = fx.git("commit-tree", tree, "-p", fx.head, "-p", second, "-m", "merge");
  const heads = [fx.base, fx.head, merge];
  const expected = oracle(
    `
root, base, heads = data
candidate = load("orch_review_candidate")
out = []
for head in heads:
    try:
        out.append(list(candidate._manifest(root, base, head, committed=True)))
    except candidate._ParentCountError:
        out.append(None)
`,
    [fx.repo, fx.base, heads],
    fx.env,
  );
  const rc = { pre: { repoDir: fx.repo }, o: { env: fx.env } } as unknown as Parameters<
    typeof committedCandidate
  >[0];
  assert.deepEqual(
    heads.map((head) => {
      const value = committedCandidate(rc, fx.base, head);
      return value && [value.tree, value.parent, value.digest];
    }),
    expected,
  );
});
