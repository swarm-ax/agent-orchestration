import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";

import {
  environment,
  inBox,
  orch,
  testHistory,
  type Setup,
} from "../../tooling/parity/history-fixture.ts";
import { runLedgerCommand } from "./entry.ts";

const line = (row: Record<string, unknown>): string => JSON.stringify(row) + "\n";
const ARCHIVE = "ledger.jsonl.archive-0000000000000001";
const ledger = (body: string): Setup => ({ home: { "ledger.jsonl": body } });
const RICH = line({ event: "complete", ref: "item-1", model: "quartz" });

const FOLLOWUPS = `providers:
  - id: claude
    policy: normal
    efforts: [low, high]
    max_concurrent: 2
    groups:
      - name: main
        status: ok
followups:
  - ref: PR-1
    kind: review
  - ref: PR-1
  - ref: gone
    kind: ci
  - ref: "  spaced item  "
    kind: review
`;

const MODELS_NOW = ["--models", "--json", "--now", "2026-02-01T00:00:00Z"];
const MODEL_EVENTS = {
  cacheOff: true,
  home: {
    "assets.yaml": FOLLOWUPS,
    [ARCHIVE]: line({ event: "model-drift", model: "quartz", ts: "2026-01-02T01:00:00Z" }),
    "ledger.jsonl":
      line({ event: "model-drift", model: "quartz", ts: "2026-01-02T02:00:00+01:00" }) +
      line({ event: "model-drift", model: 'quartz"2', ts: "2026-01-02T01:00:00Z" }) +
      line({ event: "model-open", ts: "2026-01-01T00:00:00Z" }) +
      line({ event: "effort-promotion", model: "future", ts: "2026-02-01T00:00:01Z" }),
  },
} satisfies Setup;

const stamp = (daysAgo: number, minute = 0): string =>
  new Date(Date.now() - daysAgo * 86_400_000 + minute * 60_000).toISOString().slice(0, 19) +
  "+00:00";
/** A selected attempt and its unreviewed ok after `minutes`. */
const attempt = (
  ref: string,
  model: string,
  minutes: number,
  extra: Record<string, unknown> = {},
  risk = "low",
): string => {
  const rung = { repo: "orchard", ref, run_id: ref, provider: "claude", model, effort: "high" };
  const tier = { role: "implementer", complexity: "standard", risk };
  return (
    line({ ts: stamp(20), event: "select", ...rung, ...tier }) +
    line({ ts: stamp(20, minutes), event: "complete", ...rung, ...tier, outcome: "ok", ...extra })
  );
};
const one = attempt("a", "claude-opus-5-5", 2);
const strata = (body: string, home: Record<string, string> = {}): Setup => ({
  pythonCaches: true,
  home: { "assets.yaml": FOLLOWUPS, "ledger.jsonl": body, ...home },
});
const LINEAGE = `models:
  - id: own-next
    family: anthropic
    replaces: claude-opus-5-5
`;
const NO_SOFT_WEIGHT = `${FOLLOWUPS}preferences:
  selection:
    calibration_unreviewed_ok_weight: 0
`;
const revert = (ref: string): string =>
  line({ ts: stamp(19), event: "revert", repo: "orchard", ref });
/** A `review-round` of attempt `ref`. */
const review = (ref: string, extra: Record<string, unknown>): string =>
  line({
    ts: stamp(19),
    event: "review-round",
    repo: "orchard",
    ref,
    run_id: `review-${ref}`,
    head: "abc1234",
    implementer: "claude-opus-5-5",
    implementer_run: ref,
    implementer_effort: "high",
    complexity: "standard",
    risk: "low",
    ...extra,
  });
/** An attempt nothing has finished. */
const open = (ref: string): string => attempt(ref, "claude-opus-5-5", 2).split("\n")[0] + "\n";

await testHistory(
  [
    ["models with an unreviewed attempt", ["--models"], strata(one)],
    [
      "models with several strata and a local successor",
      ["--models", "--role", "implementer"],
      strata(
        one +
          attempt("b", "claude-opus-5-5", 3) +
          attempt("c", "claude-opus-5-5", 9) +
          attempt("d", "claude-sonnet-5-5", 1) +
          attempt("f", "claude-sonnet-5-5", 7) +
          attempt("g", "claude-haiku-5-5", 1, { risk: "high" }) +
          attempt("e", "unlisted-model", 1),
        { "catalog.local.yaml": LINEAGE },
      ),
    ],
    [
      "models beside a review that names no implementer",
      ["--models"],
      strata(one + review("a", { implementer: undefined, result: "clean" })),
    ],
    ["models", ["--models"], {}],
    ["models with assets", ["--models"], { home: { "assets.yaml": FOLLOWUPS } }],
    [
      "models with a local catalog",
      MODELS_NOW,
      { home: { "catalog.local.yaml": "models:\n  - id: own\n" } },
    ],
    ["models with read-only event history", MODELS_NOW, MODEL_EVENTS],
    ["models text with read-only event history", ["--models"], MODEL_EVENTS],
    ["models ignores ref", ["--models", "--ref", "x", "--last", "1", "--risk", "low"], {}],
    ["models role refusal", ["--models", "--role", "reviewer"], {}],
    ["models json", ["--models", "--json", "--now", "2026-01-02T03:04:05+05:30"], {}],
    ["models json zulu", ["--models", "--json", "--now=2026-01-01T00:00:00Z"], {}],
  ],
  [
    [
      "models with a failed attempt",
      ["--models"],
      strata(attempt("a", "claude-opus-5-5", 2, { outcome: "failed" })),
    ],
    [
      "models with a reverted high-risk ok",
      ["--models"],
      strata(attempt("a", "claude-opus-5-5", 2, {}, "high") + revert("a")),
    ],
    [
      "models with a reverted ok of no soft weight",
      ["--models"],
      strata(one + revert("a"), { "assets.yaml": NO_SOFT_WEIGHT }),
    ],
    [
      "models with a range-diff review",
      ["--models"],
      strata(one + review("a", { result: "clean", scope: "range-diff" })),
    ],
    [
      "models with findings on an open attempt",
      ["--models"],
      strata(open("a") + review("a", { result: "findings" })),
    ],
    [
      "models with a stall of an unsupported risk",
      ["--models"],
      strata(attempt("a", "claude-opus-5-5", 5, { outcome: "stall" }, "critical")),
    ],
    [
      "models with a model event",
      ["--models"],
      strata(one + line({ event: "model-open", ts: stamp(1) })),
    ],
    [
      "models with usage telemetry",
      ["--models"],
      strata(one + line({ event: "usage", run_key: "0".repeat(64), ts: stamp(1) })),
    ],
    ["models strata as JSON", ["--models", "--json", "--now", stamp(0)], strata(one)],
    ["models strata at a pinned time", ["--models", "--now", stamp(0)], strata(one)],
    ["models strata in full", ["--models", "--full"], strata(one)],
    ["models with a ledger", ["--models"], ledger(RICH)],
    ["models with an empty ledger", ["--models"], ledger("")],
    [
      "models with unreadable assets",
      ["--models"],
      { home: { "assets.yaml": Buffer.from([0xff]) } },
    ],
    [
      "models with linked assets",
      ["--models"],
      { home: { real: FOLLOWUPS }, links: { "assets.yaml": "real" } },
    ],
    [
      "models with a malformed local catalog",
      MODELS_NOW,
      { home: { "catalog.local.yaml": "models: [1]\n" } },
    ],
    [
      "models with a cached result",
      MODELS_NOW,
      { home: { "ledger.jsonl.model-views-cache.json": "{}" } },
    ],
    [
      "models with statistical evidence and no cache",
      MODELS_NOW,
      { ...ledger(RICH), cacheOff: true },
    ],
    [
      "models with snapshots and no cache",
      MODELS_NOW,
      {
        ...ledger(line({ event: "model-snapshot", model: "m", ts: "2026-01-01T00:00:00Z" })),
        cacheOff: true,
      },
    ],
    ["models with quality events", ["--models", "--quality-events"], {}],
    ["models all", ["--models", "--all"], {}],
    ["models json refusal", ["--models", "--json", "--role", "reviewer"], {}],
    // The UTC instant is in year 10000, where Python raises OverflowError.
    ["models past year 9999", ["--models", "--now", "9999-12-31T23:59:59-00:01"], {}],
    ["models json past year 9999", ["--models", "--json", "--now=9999-12-31T23:59:59-00:01"], {}],
  ],
);

void test("history answers: models json without now", () => {
  inBox({}, (home, work, assetsPath) => {
    const env = environment(home, assetsPath);
    const start = Math.floor(Date.now() / 1000) * 1000;
    const actual = runLedgerCommand("history", ["--models", "--json"], {
      cwd: work,
      assetsPath,
      env,
    });
    const end = Date.now();
    assert.equal(actual.status, "handled", JSON.stringify(actual));
    assert.equal(actual.exitCode, 0);
    assert.equal(actual.stderr, "");
    const expected = spawnSync("python3", ["-I", orch, "history", "--models", "--json"], {
      cwd: work,
      env,
      encoding: "utf8",
    });
    assert.equal(expected.status, 0);
    assert.equal(expected.stderr, "");
    const got = JSON.parse(actual.stdout) as { as_of: string } & Record<string, unknown>;
    const want = JSON.parse(expected.stdout) as { as_of: string } & Record<string, unknown>;
    const gotMs = Date.parse(got.as_of);
    assert.ok(gotMs >= start && gotMs <= end, `as_of ${got.as_of} outside [${start}, ${end}]`);
    assert.ok(got.as_of.endsWith("+00:00"));
    got.as_of = want.as_of;
    assert.deepEqual(got, want);
  });
});

void test("history answers: models json preserves fractional seconds in as_of >= record timestamp (R1)", (t) => {
  const pinnedNow = "2026-01-21T17:07:18.800Z";
  const selectTs = "2026-01-21T17:07:17.400+00:00";
  const completeTs = "2026-01-21T17:07:18.400+00:00";
  const rung = {
    repo: "orchard",
    ref: "r1",
    run_id: "r1",
    provider: "claude",
    model: "claude-opus-5-5",
    effort: "high",
  };
  const tier = { role: "implementer", complexity: "standard", risk: "low" };
  const body =
    line({ ts: selectTs, event: "select", ...rung, ...tier }) +
    line({ ts: completeTs, event: "complete", ...rung, ...tier, outcome: "ok" });
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(pinnedNow) });
  try {
    inBox(strata(body), (home, work, assetsPath) => {
      const env = environment(home, assetsPath);
      const actual = runLedgerCommand("history", ["--models", "--json"], {
        cwd: work,
        assetsPath,
        env,
      });
      assert.equal(actual.status, "handled", JSON.stringify(actual));
      assert.equal(actual.exitCode, 0);
      assert.equal(actual.stderr, "");
      const parsed = JSON.parse(actual.stdout) as { as_of: string };
      assert.equal(parsed.as_of, "2026-01-21T17:07:18.800000+00:00");
      assert.ok(
        Date.parse(parsed.as_of) >= Date.parse(completeTs),
        `as_of ${parsed.as_of} < completeTs ${completeTs}`,
      );
    });
  } finally {
    t.mock.timers.reset();
  }
});

void test("history answers: models json formats small floats like Python (R2)", (t) => {
  const pinnedNow = "2026-01-22T00:00:00.000Z";
  const selectTs = "2026-01-01T00:00:00.000000+00:00";
  const completeTs = "2026-01-01T00:00:00.000001+00:00";
  const rung = {
    repo: "orchard",
    ref: "r2",
    run_id: "r2",
    provider: "claude",
    model: "claude-opus-5-5",
    effort: "high",
  };
  const tier = { role: "implementer", complexity: "standard", risk: "low" };
  const body =
    line({ ts: selectTs, event: "select", ...rung, ...tier }) +
    line({ ts: completeTs, event: "complete", ...rung, ...tier, outcome: "ok" });
  const assets = `${FOLLOWUPS}preferences:
  selection:
    calibration_half_life_days: 1
`;
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(pinnedNow) });
  try {
    inBox(strata(body, { "assets.yaml": assets }), (home, work, assetsPath) => {
      const env = environment(home, assetsPath);
      const actual = runLedgerCommand("history", ["--models", "--json"], {
        cwd: work,
        assetsPath,
        env,
      });
      assert.equal(actual.status, "handled", JSON.stringify(actual));
      assert.equal(actual.exitCode, 0);
      assert.equal(actual.stderr, "");
      assert.ok(
        actual.stdout.includes('"wall_seconds_median": 1e-06,'),
        `expected wall_seconds_median 1e-06 in ${actual.stdout}`,
      );
      const expected = spawnSync(
        "python3",
        ["-I", orch, "history", "--models", "--json", "--now", pinnedNow],
        { cwd: work, env, encoding: "utf8" },
      );
      assert.equal(expected.status, 0);
      const fieldText = (jsonText: string, key: string): string | undefined => {
        const marker = `"${key}": `;
        const start = jsonText.indexOf(marker);
        if (start === -1) return undefined;
        const rest = jsonText.slice(start + marker.length);
        const end = rest.indexOf(",");
        return end === -1 ? undefined : rest.slice(0, end);
      };
      const actualNEff = fieldText(actual.stdout, "n_eff");
      const expectedNEff = fieldText(expected.stdout, "n_eff");
      assert.ok(actualNEff !== undefined && expectedNEff !== undefined);
      assert.equal(actualNEff, expectedNEff);
    });
  } finally {
    t.mock.timers.reset();
  }
});
