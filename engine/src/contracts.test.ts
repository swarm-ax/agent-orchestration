import assert from "node:assert/strict";
import test from "node:test";

import events from "../contracts/events-v1.json" with { type: "json" };
import selectionMath from "../contracts/selection-math-v1.json" with { type: "json" };
import wire from "../contracts/wire-v1.json" with { type: "json" };
import { decodeEnvelopeV1 } from "../tooling/decode-envelope.ts";
import { pythonJson, type Json } from "../tooling/parity/json.ts";
import { envelopeByteBudget, isEventV1, isRpcResponse } from "./contracts.ts";
import { encodePage } from "./encode-page.ts";
import { computeOverSeverityEb, DISPOSITION_WEIGHTS } from "./state-store/entry.ts";

function isJson(value: unknown): value is Json {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    typeof value === "number"
  )
    return true;
  if (Array.isArray(value)) return value.every(isJson);
  return typeof value === "object" && Object.values(value).every(isJson);
}

void test("schema-1 board page preserves UTF-8, data and its cursor", () => {
  assert.equal(wire.byte_budget, envelopeByteBudget);
  const page = decodeEnvelopeV1(wire.page_stdout);
  assert.equal(page.truncated, true);
  assert.ok(page.next_cursor !== null && page.next_cursor !== "");
  assert.deepEqual(page.data, { plans: [{ plan: "a" }] });
  const parsed: unknown = JSON.parse(wire.page_stdout);
  assert.ok(isJson(parsed));
  assert.equal(
    pythonJson(parsed, { ensureAscii: false, separators: [",", ":"] }) + "\n",
    wire.page_stdout,
  );
  // Same character count as the remaining bytes, but twice as many UTF-8 bytes.
  assert.throws(
    () => decodeEnvelopeV1(wire.page_stdout.padEnd(envelopeByteBudget, "é")),
    RangeError,
  );
  assert.throws(
    () => decodeEnvelopeV1(wire.page_stdout.replace("next_cursor", "nextCursor")),
    TypeError,
  );
});

void test("the final board page preserves metadata truncation without a cursor", () => {
  const page = decodeEnvelopeV1(wire.page_stdout);
  page.next_cursor = null;
  for (const truncated of [true, false]) {
    page.truncated = truncated;
    const result = decodeEnvelopeV1(encodePage(page, "0123456789abcdef", 0));
    assert.deepEqual(result, page);
  }
});

void test("dispatcher fixtures cover plain, structured, error, batch and notification replies", () => {
  for (const { response } of wire.rpc) {
    if (response === null) continue;
    for (const reply of Array.isArray(response) ? response : [response]) {
      assert.ok(isRpcResponse(reply), JSON.stringify(reply));
    }
  }
  assert.equal(
    isRpcResponse({ jsonrpc: "2.0", id: 1, result: { status: 0, stderr: "", output: {} } }),
    false,
  );
  assert.equal(
    isRpcResponse({ jsonrpc: "2.0", id: 1, error: { code: -32600, message: "bad" }, result: {} }),
    false,
  );
});

void test("domain events round-trip the Python ledger line encoding", () => {
  const kinds = new Set<string>();
  for (const line of events) {
    const event: unknown = JSON.parse(line);
    assert.ok(isEventV1(event), line);
    assert.equal(pythonJson(event, { separators: [",", ":"] }) + "\n", line);
    kinds.add(event.event);
    assert.equal(isEventV1({ ...event, schema: 2 }), false);
    assert.equal(isEventV1({ ...event, data: {} }), false);
  }
  assert.equal(events.length, 10);
  assert.equal(kinds.size, 9);
  assert.equal(isEventV1({ schema: 1, event: "__proto__", data: {} }), false);

  const ninth = events[8];
  assert.ok(ninth !== undefined);
  const enriched = JSON.parse(ninth) as {
    event: string;
    data: { task_shape: Record<string, unknown>; quota_reason_mask: Record<string, unknown> };
  };
  assert.equal(enriched.event, "SelectClaimed");
  const numericShapeKeys = [
    "files_log2",
    "loc_log2",
    "prior_rounds",
    "hotspot_rework_rate",
    "test_ratio",
  ];
  const boolShapeKeys = ["is_fix_round", "lang_ts", "lang_py", "touches_high_risk"];
  for (const key of numericShapeKeys) assert.equal(typeof enriched.data.task_shape[key], "number");
  for (const key of boolShapeKeys) assert.equal(typeof enriched.data.task_shape[key], "boolean");
  for (const key of ["exhausted", "capacity", "capped", "over_pace"]) {
    assert.equal(typeof enriched.data.quota_reason_mask[key], "number");
  }
});

function assertNear(actual: number, expected: number, label: string): void {
  assert.ok(Math.abs(actual - expected) <= 1e-9, `${label}: ${actual} vs ${expected}`);
}

void test("selection-math-v1 golden oracle is self-consistent", () => {
  assert.equal(selectionMath.schema, 1);
  const excludedPools = new Set(["emergency", "metered", "fast"]);

  assert.ok(selectionMath.primal_dual_shadow_price.cases.length >= 4);
  for (const c of selectionMath.primal_dual_shadow_price.cases) {
    const i = c.input;
    const surplusEligible = !excludedPools.has(i.pool_class);
    const shadowPrice =
      !surplusEligible || i.sole_capable || i.usage_ratio <= i.safe_pace_ratio
        ? 0
        : i.base_lambda * (i.usage_ratio - i.safe_pace_ratio) * i.effort_multiplier;
    assert.equal(surplusEligible, c.expected.surplus_eligible, c.id);
    assertNear(shadowPrice, c.expected.shadow_price, c.id);
  }

  assert.ok(selectionMath.mnar_interval_censored.cases.length >= 3);
  for (const c of selectionMath.mnar_interval_censored.cases) {
    const i = c.input;
    let included: boolean;
    let weight: number;
    let pseudoY: number | null;
    if (i.risk === "high" && i.outcome === "ok" && !i.reviewed) {
      included = false;
      weight = 0;
      pseudoY = null;
    } else if (i.outcome === "ok" && !i.reviewed) {
      if (i.unreviewed_weight <= 0) {
        included = false;
        weight = 0;
        pseudoY = null;
      } else {
        included = true;
        weight = i.unreviewed_weight;
        pseudoY = 0.5 + 0.5 * i.p_clean_given_nonsevere;
      }
    } else {
      included = true;
      weight = 1;
      pseudoY = 1;
    }
    assert.equal(included, c.expected.included, c.id);
    assertNear(weight, c.expected.weight, `${c.id}.weight`);
    if (c.expected.pseudo_y === null) {
      assert.equal(pseudoY, null, `${c.id}.pseudo_y`);
    } else {
      assert.ok(pseudoY !== null);
      assertNear(pseudoY, c.expected.pseudo_y, `${c.id}.pseudo_y`);
    }
  }
});

void test("selection-math-v1 complementarity and surplus oracle cases are self-consistent", () => {
  const excludedPools = new Set(["emergency", "metered", "fast"]);

  assert.ok(selectionMath.reviewer_defect_complementarity.cases.length >= 3);
  for (const c of selectionMath.reviewer_defect_complementarity.cases) {
    if (c.mode === "pairwise") {
      const i = c.input as {
        hits: number;
        total: number;
        alpha: number;
        beta: number;
        noise_penalty: number;
      };
      const expected = c.expected as { score: number };
      const score = (i.hits + i.alpha) / (i.total + i.alpha + i.beta) - i.noise_penalty;
      assertNear(score, expected.score, c.id);
    } else if (c.mode === "submodular") {
      const {
        weights,
        r1_selected: r1,
        candidates,
      } = c.input as {
        weights: Record<string, number>;
        r1_selected: Record<string, number>;
        candidates: Array<{ id: string; probs: Record<string, number> }>;
      };
      const expected = c.expected as {
        marginals: Record<string, number>;
        best_id: string;
        best_marginal: number;
      };
      const weightEntries = Object.entries(weights);
      const baseCoverage = weightEntries.reduce((sum, [d, w]) => sum + w * (r1[d] ?? 0), 0);
      let bestId = "";
      let bestMarginal = -Infinity;
      for (const cand of candidates) {
        const nextCoverage = weightEntries.reduce((sum, [d, w]) => {
          const p1 = r1[d] ?? 0;
          const p2 = cand.probs[d] ?? 0;
          return sum + w * (1 - (1 - p1) * (1 - p2));
        }, 0);
        const marginal = nextCoverage - baseCoverage;
        const expMarginal = expected.marginals[cand.id];
        assert.ok(expMarginal !== undefined, `${c.id}.${cand.id}`);
        assertNear(marginal, expMarginal, `${c.id}.${cand.id}`);
        if (marginal > bestMarginal) {
          bestMarginal = marginal;
          bestId = cand.id;
        }
      }
      assert.equal(bestId, expected.best_id, c.id);
      assertNear(bestMarginal, expected.best_marginal, `${c.id}.best_marginal`);
    } else if (c.mode === "single_model") {
      const i = c.input as { available: string[] };
      const expected = c.expected as { best_id: string; noop: boolean };
      assert.equal(i.available[0], expected.best_id, c.id);
      assert.equal(expected.noop, true, c.id);
    } else {
      assert.fail(`unexpected mode in ${c.id}`);
    }
  }

  assert.ok(selectionMath.expiring_surplus_tie_break.cases.length >= 3);
  for (const c of selectionMath.expiring_surplus_tie_break.cases) {
    const { expiring_window_hours: windowHours, candidates } = c.input;
    const eligible = candidates
      .filter(
        (cand) =>
          !excludedPools.has(cand.pool_class) &&
          cand.remaining_fraction > 0 &&
          cand.hours_to_reset <= windowHours &&
          cand.surplus_score > 0,
      )
      .sort((a, b) => b.surplus_score - a.surplus_score);
    const winner =
      eligible.length > 0
        ? eligible[0]
        : [...candidates].sort((a, b) => a.cost_rank - b.cost_rank)[0];
    assert.ok(winner !== undefined, c.id);
    assert.equal(winner.id, c.expected.winner_id, c.id);
    assert.equal(eligible.length > 0, c.expected.promoted, `${c.id}.promoted`);
  }
});

void test("reviewer over-severity matches the shrinkage, clustering and audit vectors", () => {
  for (const { id, input, expected } of selectionMath.reviewer_overseverity_eb.cases) {
    const prSummaries =
      input.pr_summaries ??
      input.pr_clusters.map(({ weight, rounds }) => {
        let weightedScore = 0;
        let confidence = 0;
        for (const round of rounds) {
          const disposition =
            round.audit_status === "overturned" ? "overturned" : round.disposition;
          assert.ok(Object.hasOwn(DISPOSITION_WEIGHTS, disposition));
          const { z, w } = DISPOSITION_WEIGHTS[disposition as keyof typeof DISPOSITION_WEIGHTS];
          confidence += round.weight * w;
          weightedScore += round.weight * w * z;
        }
        return { zBar: weightedScore / confidence, weight };
      });
    const actual = computeOverSeverityEb({ prSummaries, mu0: input.mu0, kappa0: input.kappa0 });
    assertNear(actual.nEff, expected.n_eff, `${id}.nEff`);
    assertNear(actual.osiHat, expected.osi_hat, `${id}.osiHat`);
  }
});
