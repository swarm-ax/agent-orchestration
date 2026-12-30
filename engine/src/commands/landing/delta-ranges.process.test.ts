import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { test, type TestContext } from "node:test";

import { ref, findings, setup } from "./full-range-fixture.process.test.ts";

type Row = Record<string, unknown>;
function pair(t: TestContext, opts: Row = {}, merge = false) {
  const fx = setup(
    t,
    "- Review-options: " +
      JSON.stringify({ max_rounds: 6, chain_automatic_merges: false, ...opts }) +
      "\n",
  );
  const { git, commit, first, head } = fx;
  if (merge) {
    git("checkout", "-qb", "side");
    const side = commit("side");
    git("checkout", "-q", "feat");
    commit("main");
    git("merge", "--no-ff", side, "-m", "merge");
  }
  const tip = commit("fix");
  const prior = { ...first, ...findings, run_id: "run1" };
  const delta = { ...first, head: tip, run_id: "run2", delta_from: head, resolves: ["run1"] };
  return { ...fx, prior, delta, tip };
}
for (const kind of [
  "resolved",
  "open",
  "missing",
  "same model",
  "implementer",
  "author run",
  "amended",
  "merge",
  "multi-hop",
  "full resolves",
  "concurrent",
]) {
  void test("delta evidence " + kind, (t) => {
    const { prior, delta, parity, base, commit, first } = pair(t, {}, kind === "merge");
    const rows: Row[] = [prior, delta];
    if (kind === "open") delta.resolves = [];
    if (kind === "missing") rows.shift();
    if (kind === "same model")
      Object.assign(delta, { model: "alpha", implementer: "alpha", role: "reviewer" });
    if (kind === "implementer") Object.assign(delta, { role: "implementer" });
    if (kind === "author run")
      rows.push({ event: "select", ref, repo: "demo", role: "implementer", run_id: "run2" });
    if (kind === "amended") rows.splice(1, 0, { ...delta, ...findings, resolves: [] });
    if (kind === "multi-hop")
      rows.push({ ...first, head: commit("third"), delta_from: delta.head, run_id: "three" });
    if (kind === "full resolves")
      rows.splice(0, 2, { ...prior, head: delta.head }, { ...delta, delta_from: undefined });
    if (kind === "concurrent") rows.push({ ...prior, run_id: "late" });
    const ok = ["resolved", "amended", "multi-hop", "full resolves"].includes(kind);
    parity(rows, ok ? 0 : 3, base, kind === "merge" ? "spans unreviewed merge" : undefined);
  });
}
for (const block of [false, true])
  void test("follow-up resolution policy " + String(block), (t) => {
    const { prior, delta, parity } = pair(t, { block_followups_before_cap: block });
    parity(
      [prior, { ...delta, result: "findings", finding_classes: { "follow-up": 1 } }],
      block ? 3 : 0,
    );
  });
for (const complexity of ["hard", "complex"])
  void test("same-family floor " + complexity, (t) => {
    const { prior, delta, parity, args, repo, base, tip } = pair(t, {
      cross_family_high_risk: true,
    });
    const path = repo + "/../catalog.yaml";
    writeFileSync(
      path,
      "models:\n  - { id: alpha, family: a, provider: pool-a, rating: 30, scores: { high: 30 } }\n  - { id: beta, family: b, provider: pool-b, rating: 52, scores: { high: 52 } }\n",
    );
    args[args.indexOf("low")] = "high";
    args.push("--catalog", path, "--available", "pool-a:alpha,pool-b:beta");
    const model = { model: "alpha", family: "a", provider: "pool-a", effort: "high" };
    const reviewer = {
      ...model,
      author_family: "a",
      implementer: "alpha",
      role: "reviewer",
      relation: "same-family",
    };
    const common = { repo: "demo", ref, base, head: tip };
    parity(
      [
        { ...common, event: "implementation", role: "implementer", ...model },
        { ...common, event: "select-floor", role: "reviewer", complexity },
        { ...prior, ...reviewer },
        { ...delta, ...reviewer },
      ],
      complexity === "hard" ? 0 : 3,
    );
  });
void test("tag object cannot certify a delta", (t) => {
  const { prior, delta, git, run, head } = pair(t);
  git("tag", "-am", "annotated", "old", head);
  const { actual } = run([prior, { ...delta, delta_from: git("rev-parse", "old") }]);
  assert.deepEqual(actual, { status: "defer", reason: "non-commit delta object" });
});
void test("invalid UTF-8 from Git while matching a delta", (t) => {
  const { repo, git, first, run, head } = setup(
    t,
    '- Review-options: {"text_only_paths":["docs/"]}\n',
  );
  writeFileSync(Buffer.concat([Buffer.from(repo + "/"), Buffer.from([255])]), "x");
  git("add", "-A");
  git("commit", "-qm", "bad path");
  const { actual } = run([
    first,
    { ...first, run_id: "next", head: git("rev-parse", "HEAD"), delta_from: head },
  ]);
  assert.deepEqual(actual, { status: "defer", reason: "non-utf8 git output" });
});
void test("seeded delta histories agree with Python including receipts and ledger", (t) => {
  let state = 617;
  const next = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
  let handled = 0;
  const total = Number(process.env.AO_L3_DIFF_COUNT ?? 16);
  for (let i = 0; i < total; i++) {
    const { prior, delta, run, commit } = pair(
      t,
      {
        block_followups_before_cap: next() < 0.5,
        round_counting: next() < 0.5 ? "patch" : "review",
      },
      i % 5 === 0,
    );
    const rows: Row[] = [];
    for (const r of [
      prior,
      delta,
      ...(next() < 0.5
        ? [{ ...delta, head: commit("third"), delta_from: delta.head, run_id: "run3" }]
        : []),
    ]) {
      const row: Row = {
        ...r,
        patch_id: "p",
        result: next() < 0.5 ? "clean" : "findings",
        finding_classes: undefined,
      };
      if (row.result === "findings")
        row.finding_classes = next() < 0.5 ? { "follow-up": 1 } : { "false-pass": 1 };
      if (next() < 0.25) delete row.delta_from;
      if (next() < 0.5) row.resolves = rows.map((x) => x.run_id);
      if (next() < 0.4) Object.assign(row, { hygiene_delta: true, charge_v1: 0 });
      if (next() < 0.3) rows.push({ ...row, ...findings });
      rows.push(row);
    }
    const { actual, py, saved, expected, written, oracle } = run(rows);
    if (actual.status === "defer") {
      assert.equal(saved, null);
      assert.equal(written, "");
      continue;
    }
    handled++;
    assert.deepEqual(actual, { ...py, status: "handled" }, JSON.stringify({ i, rows, actual, py }));
    assert.deepEqual(saved, expected);
    const stable = (s: string) =>
      s
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          const { ts: _ts, idempotency_key: _key, ...event } = JSON.parse(line) as Row;
          return event;
        });
    assert.deepEqual(stable(written), stable(oracle));
  }
  t.diagnostic("native=" + String(handled) + " deferred=" + String(total - handled));
  assert.ok(handled >= total / 2);
});

void test("empty delta requires a full review of the unchanged tree", (t) => {
  const { git, base, head, first, parity } = setup(t);
  git("commit", "--allow-empty", "-qm", "same");
  parity(
    [
      { ...first, ...findings },
      {
        ...first,
        head: git("rev-parse", "HEAD"),
        delta_from: head,
        run_id: "two",
        resolves: ["one"],
      },
    ],
    3,
    base,
    "is empty",
  );
});
void test("a wider delta must address an intermediate finding", (t) => {
  const { first, prior, head, tip, commit, parity, base } = pair(t);
  parity(
    [
      first,
      { ...prior, head: tip },
      { ...first, head: commit("last"), run_id: "last", delta_from: head },
    ],
    3,
    base,
    "--resolves run1",
  );
});
void test("nonblocking target does not need a resolution", (t) => {
  const { prior, delta, parity } = pair(t, { block_followups_before_cap: false });
  parity(
    [
      { ...prior, finding_classes: { "follow-up": 1 } },
      { ...delta, resolves: [] },
    ],
    0,
  );
});

void test("a blocking delta remains a finding without predecessor coverage", (t) => {
  const { delta, parity, base } = pair(t);
  parity([{ ...delta, resolves: [], ...findings }], 3, base, "review findings: run2");
});

void test("two clean delta reviews of one destination retain both receipts", (t) => {
  const { first, delta, parity } = pair(t);
  const clean = { ...delta, resolves: [] };
  parity([first, clean, { ...clean, run_id: "third" }], 0);
});

void test("a clean full review is eligible beside a delta missing coverage", (t) => {
  const { first, delta, parity } = pair(t);
  parity(
    [
      { ...delta, resolves: [] },
      { ...first, head: delta.head },
    ],
    0,
  );
});

void test("stale clean delta history suggests the last covered head", (t) => {
  const { first, delta, parity, commit, base } = pair(t);
  commit("later");
  parity([first, { ...delta, resolves: [] }], 3, base, "--delta-from " + delta.head);
});

void test("a clean predecessor needs no merge resolution", (t) => {
  const { first, delta, parity } = pair(t, {}, true);
  parity([first, { ...delta, resolves: [] }], 0);
});

for (const result of ["clean", "findings"]) {
  void test("blocking delta after an uncovered implementer " + result + " round", (t) => {
    const { first, delta, parity, base } = pair(t);
    const source = { ...first, ...(result === "findings" ? findings : {}), role: "implementer" };
    parity([source, { ...delta, ...findings, resolves: [] }], 3, base, "review findings: run2");
  });
}

void test("a clean delta cannot borrow coverage from a later round", (t) => {
  const { first, delta, parity, base } = pair(t);
  parity([{ ...delta, resolves: [] }, first], 3, base, "restore the review");
});

function assertFallback(fx: ReturnType<typeof pair>, rows: Row[], reason: string) {
  const { args, repo, env, ledger } = fx;
  const { actual, py, saved, written } = fx.run(rows);
  assert.equal(py.exitCode, 3, py.stdout);
  assert.deepEqual(actual, { status: "defer", reason });
  assert.equal(saved, null);
  assert.equal(written, "");
  writeFileSync(ledger, rows.map((row) => JSON.stringify(row) + "\n").join(""));
  const cli = new URL("../../cli.ts", import.meta.url).pathname;
  const { status, stdout, stderr } = spawnSync(process.execPath, [cli, "land-check", ...args], {
    cwd: repo,
    env: { ...env, AO_ENGINE: "ts", AO_NO_DAEMON: "1", AO_ENGINE_SHADOW: "0" },
    encoding: "utf8",
  });
  assert.deepEqual({ exitCode: status, stdout, stderr }, py);
  return py;
}

for (const later of [false, true]) {
  void test(
    (later ? "later" : "earlier") + " intermediate finding without a reviewed source",
    (t) => {
      const fx = pair(t);
      const { prior, delta, commit, tip } = fx;
      const intermediate = { ...prior, head: tip };
      const blocking = { ...delta, head: commit("last"), ...findings, resolves: [] };
      if (later) {
        const py = assertFallback(fx, [blocking, intermediate], "contained recovery target");
        assert.ok(py.stdout.includes("review findings: run1"), py.stdout);
        return;
      }
      const { actual, py } = fx.run([intermediate, blocking]);
      assert.equal(py.exitCode, 3, py.stdout);
      assert.equal(py.stdout.includes("review findings: run1"), false, py.stdout);
      assert.deepEqual(actual, { status: "handled", ...py });
    },
  );
}

void test("an implementer cannot certify an unchainable merge", (t) => {
  const fx = pair(t, { chain_automatic_merges: true }, true);
  const { first, delta } = fx;
  const rows = [
    { event: "select", ref, repo: "demo", role: "implementer", run_id: "run2" },
    { ...first, run_id: "run1" },
    { ...delta, resolves: [] },
  ];
  const py = assertFallback(fx, rows, "nonblocking merge history");
  assert.ok(py.stdout.includes("cannot chain merge"), py.stdout);
});

for (const source of [false, true]) {
  void test(
    "a later full review clears the " + (source ? "source" : "intermediate") + " finding",
    (t) => {
      const fx = pair(t);
      const head = source ? fx.head : fx.tip;
      const rows = [
        { ...fx.delta, head: fx.commit("last"), ...findings, resolves: [] },
        { ...fx.prior, head },
        { ...fx.first, head, run_id: "run3" },
      ];
      const py = assertFallback(fx, rows, "contained recovery target");
      assert.deepEqual(
        py.stdout.split("\n").filter((line) => line.startsWith("review findings:")),
        ["review findings: run2"],
      );
    },
  );
}

void test("a later resolution clears the implementer's finding on the delta source", (t) => {
  const fx = pair(t);
  const rows = [
    { ...fx.prior, role: "implementer" },
    { ...fx.delta, head: fx.commit("last"), ...findings, resolves: [] },
    { ...fx.first, run_id: "run3", resolves: ["run1"] },
  ];
  const py = assertFallback(fx, rows, "contained recovery target");
  assert.deepEqual(
    py.stdout.split("\n").filter((line) => line.startsWith("review findings:")),
    ["review findings: run2"],
  );
});
