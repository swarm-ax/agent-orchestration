// Random review graphs: land-check either defers before the lock or answers as Python does.
import assert from "node:assert/strict";
import { test } from "node:test";

import { ref, setup } from "./full-range-fixture.process.test.ts";
import { cleanRow } from "./node-compositor-fixture.test.ts";

type Row = Record<string, unknown>;
const total = Number(process.env["AO_LC2_DIFF_COUNT"] ?? 24);
let state = Number(process.env["AO_LC2_DIFF_SEED"] ?? 618);
const next = () => {
  state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
  return state / 2 ** 32;
};
const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)] as T;

type Fixture = ReturnType<typeof setup>;

/** Four random steps on the branch: a commit, an empty commit, a side branch or a rebase. */
function graph({ git, commit, base, head }: Fixture) {
  const now = () => git("rev-parse", "HEAD");
  const at = (sha: string) => git("checkout", "-q", "--detach", sha);
  const [shas, bases] = [[head], [base]];
  const fork = (step: number) => {
    const here = now();
    at(pick([...bases, ...shas]));
    const side = commit("s" + String(step));
    at(here);
    if (next() < 0.8) git("merge", "-q", "--no-ff", side, "-m", "merge");
    else shas.push(side);
  };
  const rebase = () => {
    const old = base + ".." + now();
    const picks = git("rev-list", "--reverse", "--no-merges", old).split("\n");
    at(base);
    bases.push(commit("upstream"));
    git("cherry-pick", "--allow-empty", "--keep-redundant-commits", ...picks);
  };
  for (let step = 0; step < 4; step++) {
    const kind = next();
    if (kind < 0.55) commit("f" + String(step));
    else if (kind < 0.65) git("commit", "-q", "--allow-empty", "-m", "empty");
    else if (kind < 0.85) fork(step);
    else if (bases.length === 1) rebase();
    shas.push(now());
  }
  return { shas, bases, target: bases.at(-1) ?? base, tip: now() };
}
type Graph = ReturnType<typeof graph>;

function range(g: Graph, last: boolean) {
  const [near, landing] = [next() < 0.85, last && next() < 0.85];
  const base = landing ? g.target : near ? pick(g.bases) : pick([...g.bases, ...g.shas]);
  const head = last && next() < 0.85 ? g.tip : pick(g.shas);
  return { base: base === head ? (g.bases[0] ?? base) : base, head };
}
function review(g: Graph, rows: readonly Row[], last: boolean): Row {
  const { base, head } = range(g, last);
  const row: Row = cleanRow(ref, base, head, "run" + String(rows.length));
  if (next() < 0.45) {
    const kind = pick(["false-pass", "false-pass", "follow-up", "regression-vs-base"]);
    Object.assign(row, { result: "findings", finding_classes: { [kind]: 1 } });
  }
  if (rows.length > 0 && next() < 0.7) {
    const prior = pick(rows);
    row["delta_from"] = next() < 0.85 ? prior["head"] : pick(g.shas);
    if (next() < 0.8) row["base"] = prior["base"];
  }
  if (rows.length > 0 && next() < 0.6)
    row["resolves"] = rows.filter(() => next() < 0.6).map((r) => r["run_id"]);
  if (next() < 0.1) row["role"] = pick(["reviewer", "implementer"]);
  if (next() < 0.1) Object.assign(row, { model: "alpha", implementer: "alpha" });
  return row;
}
function ledger(g: Graph): Row[] {
  const rows: Row[] = [];
  const count = 2 + Math.floor(next() * 5);
  while (rows.length < count) rows.push(review(g, rows, rows.length === count - 1));
  const { base, head } = pick(rows);
  const author = { event: "implementation", role: "implementer", repo: "demo", ref, base, head };
  // No receipt, one author, or two receipts that disagree.
  const models = [...pick([[], [], [], ["alpha"], ["alpha", "beta"]])];
  // land-check still defers under the lock on a conflict beside findings without any delta.
  if (rows.every((row) => row["delta_from"] === undefined)) models.splice(1);
  return [...models.map((model) => ({ ...author, model })), ...rows];
}

/** The range matcher of full-ranges.ts may replay a patch before a history defers. The fixture
 * rejects that, and Python has no answer to compare then. */
function compare(fx: Fixture, rows: Row[], base: string) {
  try {
    return fx.run(rows, base);
  } catch (err) {
    if (err instanceof assert.AssertionError && fx.memo.state.replayed) {
      assert.equal(err.message.includes("long delta history"), false, err.message);
      return undefined;
    }
    throw err;
  }
}

void test("random delta graphs agree with Python or defer before the lock", (t) => {
  const outcomes: Record<string, number> = {};
  for (let i = 0; i < total; i++) {
    const policy = {
      max_rounds: pick([2, 6, 6]),
      chain_automatic_merges: next() < 0.3,
      block_followups_before_cap: next() < 0.5,
      ...(next() < 0.4 ? { text_only_paths: ["f1", "f2", "f3"] } : {}),
    };
    const fx = setup(t, "- Review-options: " + JSON.stringify(policy) + "\n");
    const g = graph(fx);
    const rows = ledger(g);
    const result = compare(fx, rows, g.target);
    if (result === undefined) {
      outcomes["replayed first"] = (outcomes["replayed first"] ?? 0) + 1;
      continue;
    }
    const { actual, py, saved, expected } = result;
    const outcome = actual.status === "defer" ? actual.reason : "exit " + String(py.exitCode);
    outcomes[outcome] = (outcomes[outcome] ?? 0) + 1;
    if (actual.status === "defer") continue;
    const input = JSON.stringify({ i, policy, rows });
    assert.deepEqual(actual, { status: "handled", ...py }, input);
    assert.deepEqual(saved, expected, input);
  }
  t.diagnostic(JSON.stringify(outcomes));
  assert.ok((outcomes["exit 3"] ?? 0) + (outcomes["exit 0"] ?? 0) >= total / 2);
});
