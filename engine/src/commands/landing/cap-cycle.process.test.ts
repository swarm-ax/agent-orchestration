import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { test } from "node:test";

import { capFixture, type Row } from "./cap-landing-fixture.test.ts";

const options = { max_rounds: 1, post_cap_fix_review: "once", cross_family_high_risk: "strict" };
const original = { cap_v1: 1, cycle: "c", spend_run: "run1", candidate: "ORIGINAL" };
const bound = { ...original, worker_run: "final" };
const verdict = {
  cap_decision: "land",
  cap_cycle: "c",
  run_id: "final",
  role: "reviewer",
  provider: "local",
  model: "beta",
  effort: "high",
  implementer: "alpha",
};
const cases: [Row, Row[], number, string][] = [
  [original, [], 3, "save current provider:model"],
  [{ ...original, selection: "s" }, [], 3, "dispatch-check"],
  [bound, [], 3, "review-round"],
  [bound, [verdict], 0, ""],
  [bound, [{ ...verdict, evidence: [] }], 3, "restore the independent"],
  [bound, [{ ...verdict, cap_cycle: "other" }], 3, "restore the bound"],
  [bound, [{ ...verdict, cap_decision: "close-and-redesign" }], 3, "--close-and-redesign"],
  [{ ...bound, selection: "s" }, [{ ...verdict, cap_selection: "s" }], 3, "missing or duplicate"],
];
for (const [slot, final, code, pattern] of cases)
  void test("cap cycle " + (pattern || "land"), (t) => {
    const fx = capFixture(t, options);
    fx.parity(
      [...fx.rounds(1), fx.cap(slot), ...final.map((r) => ({ ...fx.first, ...r }))],
      code,
      pattern,
    );
  });

void test("a pending correction reserves the changed range", (t) => {
  const fx = capFixture(t, options);
  const head = fx.commit("fix");
  fx.parity([...fx.rounds(1), fx.cap(original)], 3, "review-" + head);
});

function selected(fx: ReturnType<typeof capFixture>, head: string, model: string) {
  const catalog = fx.ledger + ".yaml";
  writeFileSync(
    catalog,
    "models:\n  - id: alpha\n    family: first\n    provider: local\n  - id: beta\n    family: second\n    provider: local\n",
  );
  fx.args.push("--catalog", catalog);
  const selection = "chosen";
  const rung = "local:" + model + "@high";
  const common = {
    repo: "demo",
    ref: fx.first.ref,
    base: fx.base,
    head,
    cycle: "c",
    ts: "2026-12-25T11:00:00+00:00",
    role: "reviewer",
    complexity: "hard",
    risk: "high",
    service_tier: "default",
    run_id: selection,
    rung,
  };
  const receipt = {
    ...common,
    event: "select-receipt",
    provisional: false,
    rubric: null,
    candidates: [rung],
    score_breakdown: { [rung]: { capability: 60 } },
  };
  const worker = {
    ...common,
    event: "select",
    worker_run: "final",
    provider: "local",
    model,
    effort: "high",
    requested: rung,
  };
  const fix = head === fx.head ? {} : { candidate: "FIX", fix_origin: [fx.base, head] };
  return [
    ...fx.rounds(1),
    fx.cap({ ...bound, head, selection, ...fix }),
    receipt,
    worker,
    { ...fx.first, ...verdict, head, model, cap_selection: selection },
  ];
}

for (const model of ["alpha", "beta"])
  void test("corrected verdict with selected reviewer " + model, (t) => {
    const fx = capFixture(t, options);
    const rows = selected(fx, fx.commit("fix"), model);
    fx.parity(
      rows,
      model === "beta" ? 0 : 3,
      model === "beta" ? "" : "restore the original eligible reviewer",
    );
  });

void test("seeded correction differential including pre-lock defers", (t) => {
  let seed = 617;
  const next = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);
  const total = Number(process.env.AO_CYCLE_COUNT ?? 10);
  for (let i = 0; i < total; i++) {
    const fx = capFixture(t, options);
    const kind = i % 10;
    const head = kind !== 9 && next() % 3 === 0 ? fx.commit("fix") : fx.head;
    const slot = fx.cap({
      ...bound,
      head,
      ...(head === fx.head ? {} : { candidate: "FIX", fix_origin: [fx.base, head] }),
    });
    const final = { ...fx.first, ...verdict, head };
    const rows: Row[] = [...fx.rounds(1), slot, final];
    if (kind === 0) fx.parity(selected(fx, head, "beta"), 0);
    if (kind === 1)
      fx.parity(selected(fx, head, "alpha"), 3, "restore the original eligible reviewer");
    if (kind === 2)
      fx.parity(
        [
          ...rows,
          {
            event: "complete",
            ref: fx.first.ref,
            repo: "demo",
            role: next() % 2 ? "implementer" : "orchestrator",
            worker_run: "final",
          },
        ],
        3,
        "restore the independent",
      );
    if (kind === 3) fx.parity(rows.slice(0, 2), 3, "worker final");
    if (kind === 4)
      fx.parity(
        [...rows.slice(0, 2), { ...slot, worker_run: "w" + String(next()) }],
        3,
        "restore consistent",
      );
    if (kind === 5)
      fx.parity(
        [...rows.slice(0, 2), { ...final, cap_decision: "close-and-redesign" }],
        3,
        "--close-and-redesign",
      );
    if (kind === 6)
      fx.parity(
        [...fx.rounds(1), fx.cap({ ...original, selection: "s" + String(next()) })],
        3,
        head === fx.head ? "dispatch-check" : "save current",
      );
    if (kind === 7 || kind === 8) {
      const ref_identity =
        kind === 7
          ? { version: 1, kind: "unverified", item_kind: "pr", item_id: "7", claim: "" }
          : {
              version: 1,
              kind: "pr",
              authority: "github.com",
              repo_path: "org/demo",
              item_id: "8",
              proof: { fetch: "github.com/org/demo" },
            };
      fx.deferred(
        [
          ...rows,
          { repo: "demo", ref: fx.first.ref, event: "future-" + String(next()), ref_identity },
        ],
        "unverified ref identity",
      );
    }
    if (kind === 9) {
      fx.git("checkout", "-q", "--detach", fx.base);
      const base = fx.commit("upstream");
      fx.git("cherry-pick", fx.head);
      fx.parity(rows, 3, "dispatch the selected reviewer", base);
    }
  }
});

void test("a replayed binding survives a late unbound snapshot and a legacy snapshot", (t) => {
  const fx = capFixture(t, options);
  const rows = selected(fx, fx.head, "beta");
  rows.splice(
    2,
    0,
    fx.cap({ ...bound, selection: "chosen" }),
    fx.cap(original),
    fx.cap({ worker_run: "stale" }),
  );
  fx.parity(rows, 0);
});

void test("selection validation rejects a tampered binding", (t) => {
  const fx = capFixture(t, options);
  const rows = selected(fx, fx.commit("fix"), "beta");
  Object.assign(rows[3] ?? {}, { verified: "yes" });
  fx.parity(rows, 3, "restore the original eligible reviewer");
});

void test("the verdict supersedes findings on its own range", (t) => {
  const fx = capFixture(t, options);
  const rows = selected(fx, fx.head, "beta");
  Object.assign(rows[0] ?? {}, { result: "findings", finding_classes: { "false-pass": 1 } });
  fx.parity(rows, 0);
});

for (const result of ["clean", "findings"])
  void test("corrected verdict without selection " + result, (t) => {
    const fx = capFixture(t, options);
    const head = fx.commit("fix");
    const slot = fx.cap({ ...bound, head, candidate: "FIX", fix_origin: [fx.base, head] });
    const final = { ...fx.first, ...verdict, head, result };
    fx.parity(
      [...fx.rounds(1), fx.cap(original), slot, final],
      3,
      result === "clean" ? "selection receipt" : "corrected review has findings",
    );
  });

for (const second of [{}, { selection: "next" }, { selection: "next", worker_run: "other" }])
  void test("return to a bound range after an amendment " + JSON.stringify(second), (t) => {
    const fx = capFixture(t, options);
    fx.git("commit", "--amend", "-qm", "same patch");
    const head = fx.git("rev-parse", "HEAD");
    fx.git("checkout", "--detach", "-q", fx.head);
    const rows = [...fx.rounds(1), fx.cap(bound), fx.cap({ ...original, head, ...second })];
    const out = fx.parity(rows, 3, "review-round --cap");
    assert.ok(out.includes("--base " + fx.base + " --head " + fx.head), out);
  });

void test("missing cycle on slot, receipt and binding defers before the lock", (t) => {
  const fx = capFixture(t, options);
  const rows: Row[] = selected(fx, fx.head, "beta");
  for (const row of rows) delete row.cycle;
  Object.assign(rows.at(-1) ?? {}, { cap_cycle: rows[1]?.ts });
  const { reason, py } = fx.compare(rows);
  assert.equal(py.exitCode, 1);
  assert.equal(reason, "missing cap selection cycle");
});

for (const phase of ["final", "correction"])
  void test("a resolved insertion conflict still requires a fresh " + phase + " review", (t) => {
    const fx = capFixture(t, options);
    const save = (lines: string) => {
      writeFileSync(fx.repo + "/list", "start\n" + lines + "end\n");
      fx.git("add", "list");
      fx.git("commit", "-qm", "entries");
      return fx.git("rev-parse", "HEAD");
    };
    fx.git("checkout", "-q", "--detach", fx.base);
    const old = save("");
    const spend = phase === "correction" ? fx.commit("fix-scope") : old;
    const reviewed = save("feature\n");
    const range = { base: old, head: reviewed };
    fx.git("checkout", "-q", "--detach", old);
    const base = save("upstream\n");
    if (phase === "correction") fx.git("cherry-pick", spend);
    const head = save("upstream\nfeature\n");
    const rows =
      phase === "final"
        ? [
            ...fx.rounds(1, range),
            fx.cap({ ...bound, ...range }),
            { ...fx.first, ...verdict, ...range },
          ]
        : [
            ...fx.rounds(1, { base: old, head: spend }),
            fx.cap({ ...original, ...range, candidate: "FIX", fix_origin: [old, reviewed] }),
          ];
    fx.parity(
      rows,
      3,
      phase === "final" ? "dispatch the selected reviewer" : "review-" + head,
      base,
    );
  });

for (const model of ["missing", "alpha"]) {
  void test("correction checks scope author " + model, (t) => {
    const fx = capFixture(t, options);
    const rows = selected(fx, fx.head, "beta");
    const author = {
      event: "implementation",
      role: "implementer",
      repo: "demo",
      ref: fx.first.ref,
      base: fx.base,
      head: fx.head,
      model,
    };
    fx.parity(
      [author, ...rows],
      model === "missing" ? 3 : 0,
      model === "missing" ? "restore model 'missing'" : "",
    );
  });
}

void test("conflicting author receipts hold a pending correction", (t) => {
  const fx = capFixture(t, options);
  const author = {
    event: "implementation",
    role: "implementer",
    repo: "demo",
    ref: fx.first.ref,
    base: fx.base,
    head: fx.head,
    model: "alpha",
  };
  fx.parity(
    [author, { ...author, model: "other" }, ...fx.rounds(1), fx.cap(original)],
    3,
    "reconcile conflicting scope author receipts",
  );
});

void test("missing spending commits hold with target recovery", (t) => {
  const fx = capFixture(t, options);
  const base = "f".repeat(40);
  fx.parity([...fx.rounds(1, { base }), fx.cap(original)], 3, "missing reviewed commits for");
});

for (const receipt of [false, true])
  void test("manual merge at the cap with second-parent receipt " + String(receipt), (t) => {
    const fx = capFixture(t, options);
    const rows = [...fx.rounds(1), fx.cap(bound), { ...fx.first, ...verdict }];
    fx.git("checkout", "-q", "--detach", fx.base);
    const base = fx.commit("upstream");
    fx.git("checkout", "-q", "feat");
    fx.commit("removed");
    fx.git("merge", "--no-commit", base);
    fx.git("rm", "-q", "removed");
    fx.git("commit", "-qm", "manual merge");
    const head = fx.git("rev-parse", "HEAD");
    if (receipt)
      rows.push({
        event: "implementation",
        ref: fx.first.ref,
        repo: "demo",
        role: "implementer",
        model: "alpha",
        base,
        head,
      });
    fx.parity(rows, 3, receipt ? "dispatch the selected reviewer" : "scope --repo", base);
  });
