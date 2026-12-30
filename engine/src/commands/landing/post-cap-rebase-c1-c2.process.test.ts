// Differential Python <-> TypeScript tests for C1 and C2 (#2969) in land-check and select.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { test } from "node:test";

import { capFixture, type Row } from "./cap-landing-fixture.test.ts";
import { findings, ref } from "./full-range-fixture.process.test.ts";

const LAND = { cap_decision: "land", run_id: "final" };

const threeFamilyCatalog =
  "models:\n" +
  "  - id: alpha\n    family: first\n    provider: local\n" +
  "  - id: beta\n    family: second\n    provider: local\n" +
  "  - id: gamma\n    family: third\n    provider: local\n";

function rebaseHead(fx: ReturnType<typeof capFixture>, base: string, head: string, name: string) {
  fx.git("checkout", "-q", "--detach", base);
  const nextBase = fx.commit(name);
  fx.git("cherry-pick", head);
  const nextHead = fx.git("rev-parse", "HEAD");
  return { base: nextBase, head: nextHead };
}

function landedRows(fx: ReturnType<typeof capFixture>): Row[] {
  return [
    ...fx.rounds(2, findings),
    fx.cap({ worker_run: "final" }),
    { ...fx.first, implementer: "alpha", resolves: ["run1", "run2"], ...LAND },
  ];
}

function boundUpdate(
  fx: ReturnType<typeof capFixture>,
  base: string,
  head: string,
  {
    worker,
    model,
    family,
    implementer,
    author_family = "first",
    cap_decision,
    result = "clean",
    extra = {},
  }: {
    worker: string;
    model: string;
    family: string;
    implementer: string;
    author_family?: string;
    cap_decision: "land" | "close-and-redesign";
    result?: string;
    extra?: Row;
  },
): Row[] {
  const run_id = "review-" + head + "-1";
  const rung = `local:${model}@high`;
  const common = { repo: "demo", ref, base, head, role: "reviewer", run_id };
  return [
    { ...common, event: "select-receipt", rung },
    {
      ...common,
      event: "select",
      worker_run: worker,
      requested: rung,
      model,
      provider: "local",
      effort: "high",
    },
    {
      ...fx.first,
      ...common,
      event: "review-round",
      run_id: worker,
      model,
      provider: "local",
      effort: "high",
      implementer,
      family,
      author_family,
      relation: "cross-family",
      full_rebase: true,
      cap_decision,
      result,
      ...extra,
    },
  ];
}

void test("a clean post-cap rebase lands without --target under a verified ref", (t) => {
  const fx = capFixture(t, { max_rounds: 2 });
  const checkoutRef = "github.com/o/r#1";
  fx.git("remote", "set-url", "origin", "https://github.com/o/r.git");
  for (const flag of ["--target", "--forge-state", "--write-receipt"])
    fx.args.splice(fx.args.indexOf(flag), 2);
  const catalog = fx.ledger + ".yaml";
  writeFileSync(catalog, threeFamilyCatalog);
  const { base, head } = rebaseHead(fx, fx.base, fx.head, "up-verified");
  fx.args[fx.args.indexOf("--ref") + 1] = checkoutRef;
  fx.args.push("--base", base, "--head", head, "--catalog", catalog);
  const update = boundUpdate(fx, base, head, {
    worker: "rev-verified",
    model: "beta",
    family: "second",
    implementer: "alpha",
    cap_decision: "land",
  });
  const rows = [
    ...fx.rounds(2),
    fx.cap({ worker_run: "final" }),
    { ...fx.first, implementer: "alpha", ...LAND },
    ...update,
  ].map((row) => ({ ...row, ref: checkoutRef }));
  const out = fx.parity(rows, 0, "action: land now", base);
  assert.ok(!out.includes("current=distinct shadow=same"), out);
});

void test("C1 parity: persisted full_rebase close-and-redesign blocks (B1,H1), (B3,H3) and (B2,H2')", (t) => {
  const fx = capFixture(t, { max_rounds: 2 });
  const b1 = fx.base;
  const h1 = fx.head;
  const { base: b2, head: h2 } = rebaseHead(fx, b1, h1, "up-b2");
  const rejected = boundUpdate(fx, b2, h2, {
    worker: "rev-b2",
    model: "beta",
    family: "second",
    implementer: "alpha",
    cap_decision: "close-and-redesign",
    result: "findings",
    extra: { finding_classes: { security: 1 } },
  });
  const rows = [...landedRows(fx), ...rejected];

  // Bypass (a): land-check on original (B1, H1) MUST hold with --close-and-redesign in both Py & TS.
  fx.git("checkout", "-q", "--detach", h1);
  fx.parity(rows, 3, "--close-and-redesign", b1);

  // Bypass (b): advance main B2 -> B3 and cleanly rebase to (B3, H3) MUST hold with --close-and-redesign.
  const { base: b3, head: h3 } = rebaseHead(fx, b2, h2, "up-b3");
  const cleanB3 = boundUpdate(fx, b3, h3, {
    worker: "rev-b3",
    model: "beta",
    family: "second",
    implementer: "alpha",
    cap_decision: "land",
  });
  fx.git("checkout", "-q", "--detach", h3);
  fx.parity([...rows, ...cleanB3], 3, "--close-and-redesign", b3);

  // Bypass (c): amend H2 -> H2' on B2 MUST hold with --close-and-redesign.
  fx.git("checkout", "-q", "--detach", h2);
  fx.git("commit", "--amend", "--no-edit", "--date", "2026-12-29T12:34:56Z");
  const h2Prime = fx.git("rev-parse", "HEAD");
  assert.notEqual(h2Prime, h2);
  const cleanH2Prime = boundUpdate(fx, b2, h2Prime, {
    worker: "rev-b2-prime",
    model: "beta",
    family: "second",
    implementer: "alpha",
    cap_decision: "land",
  });
  fx.parity([...rows, ...cleanH2Prime], 3, "--close-and-redesign", b2);
});

for (const reviewer of ["beta", "gamma"] as const)
  void test(`C2 parity: intermediate full_rebase author B at H2 (${reviewer === "beta" ? "rejects B" : "allows independent C"} at H3 under High risk)`, (t) => {
    const fx = capFixture(t, { max_rounds: 2, cross_family_high_risk: true });
    const catalog = fx.ledger + ".yaml";
    writeFileSync(catalog, threeFamilyCatalog);
    fx.args[fx.args.indexOf("--risk") + 1] = "high";
    fx.args.push("--catalog", catalog, "--available", "local:alpha,local:beta,local:gamma");

    const b1 = fx.base;
    const h1 = fx.head;
    // Original V_LAND: alpha implements (B1, H1), gamma reviews clean.
    const baseRows: Row[] = [
      ...fx.rounds(2, findings),
      fx.cap({ worker_run: "final" }),
      {
        ...fx.first,
        implementer: "alpha",
        model: "gamma",
        family: "third",
        author_family: "first",
        relation: "cross-family",
        ...LAND,
      },
    ];

    // Intermediate rebase (B2, H2): beta authored resolution (scope at H2), gamma reviewed cleanly.
    const { base: b2, head: h2 } = rebaseHead(fx, b1, h1, "up-b2-c2");
    const scopeB = {
      event: "implementation",
      repo: "demo",
      ref,
      base: b2,
      head: h2,
      role: "implementer",
      model: "beta",
      family: "second",
      provider: "local",
      effort: "high",
      dirty: false,
      ts: "2026-12-25T10:00:00Z",
      run_id: "scope-b-h2",
    };
    const midReview = boundUpdate(fx, b2, h2, {
      worker: "rev-h2",
      model: "gamma",
      family: "third",
      implementer: "beta",
      cap_decision: "land",
    });

    // Later rebase (B3, H3): alpha cleanly rebased H2 -> H3.
    const { base: b3, head: h3 } = rebaseHead(fx, b2, h2, "up-b3-c2");
    const scopeA = {
      event: "implementation",
      repo: "demo",
      ref,
      base: b3,
      head: h3,
      role: "implementer",
      model: "alpha",
      family: "first",
      provider: "local",
      effort: "high",
      dirty: false,
      ts: "2026-12-25T10:00:00Z",
      run_id: "scope-a-h3",
    };

    const reviewH3 = boundUpdate(fx, b3, h3, {
      worker: `rev-h3-by-${reviewer}`,
      model: reviewer,
      family: reviewer === "beta" ? "second" : "third",
      implementer: "alpha",
      cap_decision: "land",
    });
    fx.git("checkout", "-q", "--detach", h3);
    fx.parity(
      [...baseRows, scopeB, ...midReview, scopeA, ...reviewH3],
      reviewer === "beta" ? 3 : 0,
      reviewer === "beta" ? "select --role reviewer" : "pass the receipt",
      b3,
    );
  });

for (const step of ["h2-lands", "h3-rejects-beta"] as const)
  void test(`F1 parity (post_cap_fix_review=once): final reviewer beta later resolves H2 (${step})`, (t) => {
    const fx = capFixture(t, {
      max_rounds: 2,
      cross_family_high_risk: true,
      post_cap_fix_review: "once",
    });
    const catalog = fx.ledger + ".yaml";
    writeFileSync(catalog, threeFamilyCatalog);
    fx.args[fx.args.indexOf("--risk") + 1] = "high";
    fx.args.push("--catalog", catalog, "--available", "local:alpha,local:beta,local:gamma");

    const [b1, h1] = [fx.base, fx.head];
    const finalSel = "sel-final-once";
    const cycle = "cycle-f1-once";
    const selCommon = {
      repo: "demo",
      ref,
      base: b1,
      head: h1,
      cycle,
      ts: "2026-12-25T11:00:00+00:00",
      role: "reviewer",
      complexity: "hard",
      risk: "high",
      service_tier: "default",
      run_id: finalSel,
      rung: "local:beta@high",
    };
    const baseRows: Row[] = [
      ...fx.rounds(2, findings),
      {
        ...selCommon,
        event: "select-receipt",
        provisional: false,
        rubric: null,
        candidates: ["local:beta@high"],
        score_breakdown: { "local:beta@high": { capability: 60 } },
        review_families: ["first", "second", "third"],
        usable_review_families: ["first", "second", "third"],
      },
      {
        ...selCommon,
        event: "select",
        worker_run: "final-once",
        requested: "local:beta@high",
        model: "beta",
        provider: "local",
        effort: "high",
        exact_run: true,
      },
      fx.cap({
        cap_v1: 1,
        cycle,
        spend_run: "run2",
        candidate: "ORIGINAL",
        fix_origin: null,
        selection: finalSel,
        worker_run: "final-once",
      }),
      {
        ...fx.first,
        run_id: "final-once",
        role: "reviewer",
        implementer: "alpha",
        model: "beta",
        provider: "local",
        effort: "high",
        family: "second",
        author_family: "first",
        relation: "cross-family",
        cap_decision: "land",
        cap_cycle: cycle,
        cap_selection: finalSel,
      },
    ];

    const { base: b2, head: h2 } = rebaseHead(fx, b1, h1, "up-b2-f1");
    const scopeB = {
      event: "implementation",
      repo: "demo",
      ref,
      base: b2,
      head: h2,
      role: "implementer",
      model: "beta",
      family: "second",
      provider: "local",
      effort: "high",
      dirty: false,
      ts: "2026-12-25T10:00:00Z",
      run_id: "scope-b-f1",
    };
    const midReview = boundUpdate(fx, b2, h2, {
      worker: "rev-h2-f1",
      model: "gamma",
      family: "third",
      implementer: "beta",
      author_family: "second",
      cap_decision: "land",
    });
    if (step === "h2-lands") {
      fx.git("checkout", "-q", "--detach", h2);
      fx.parity([...baseRows, scopeB, ...midReview], 0, "pass the receipt", b2);
      return;
    }

    const { base: b3, head: h3 } = rebaseHead(fx, b2, h2, "up-b3-f1");
    const scopeA = {
      event: "implementation",
      repo: "demo",
      ref,
      base: b3,
      head: h3,
      role: "implementer",
      model: "alpha",
      family: "first",
      provider: "local",
      effort: "high",
      dirty: false,
      ts: "2026-12-25T10:00:00Z",
      run_id: "scope-a-f1",
    };
    const betaAtH3 = boundUpdate(fx, b3, h3, {
      worker: "rev-h3-f1-beta",
      model: "beta",
      family: "second",
      implementer: "alpha",
      cap_decision: "land",
    });
    fx.git("checkout", "-q", "--detach", h3);
    fx.parity(
      [...baseRows, scopeB, ...midReview, scopeA, ...betaAtH3],
      3,
      "select --role reviewer",
      b3,
    );
  });
