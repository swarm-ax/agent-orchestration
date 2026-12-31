// Differential of the reviewer readings against the Python functions they port: the pacing math of a
// pool's windows, its next renewal, and which models may review an author. No command reaches them
// yet, so this test and the cut that ranks with them are their only callers.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import test from "node:test";

import type { YamlMap, YamlValue } from "../core/yaml.ts";
import type { Row } from "./rank.ts";
import { stageOf, supersede } from "./reviewer-identity.ts";
import { nextReset, pacing, partitions } from "./reviewer-pacing.ts";
import { guarded, handled } from "./types.ts";

const scripts = join(import.meta.dirname, "../../../skills/agent-orchestration/scripts");

const ORACLE = `import json,sys
from datetime import datetime,timezone
sys.path.insert(0,sys.argv[1])
import orch
quota=orch._sibling_module("orch_dispatch_quota")
pacing=orch._sibling_module("orch_quota_pacing")
policy=orch._sibling_module("orch_review_policy")
ranking=orch._sibling_module("orch_ranking")
job=json.load(sys.stdin)
now=datetime.fromtimestamp(job["now"]/1000,timezone.utc)
out={"pools":[],"stages":[],"keys":[],"partitions":[bool(quota.partitions_quota(orch,p)) for p in job["partitions"]]}
for case in job["pools"]:
    p,g=case["pool"],case.get("group")
    now=datetime.fromtimestamp(case.get("now",job["now"])/1000,timezone.utc)
    over,_=quota.window_pace_state(orch,p,g,now,margin_pct=10)
    plain,_=quota._quota_pace(orch,p,g,now)
    options=pacing.settings(orch,None)
    windows=pacing.projections(orch,p,g,now,options)
    reserve=max(pacing.reserve_penalty(options,windows,case["policy"],high_risk=case["highRisk"]),pacing.budget_penalty(windows))
    surplus=pacing.surplus(windows,cost_class="normal",effort="high",emergency_efforts=set(),service_tier="default",pool=p)
    reset=orch.candidate_next_reset(p,g,now)
    out["pools"].append({"over":bool(over),"plain":plain is not None,"reserve":reserve,"surplus":surplus,
        "reset":reset.timestamp()*1000 if reset else None})
author=job["author"]
for model in job["models"]:
    if policy.independent(author,model):
        out["stages"].append(1 if orch.review_family(author)!=orch.review_family(model) else 2)
    else:
        out["stages"].append(3 if policy.same_model(author,model) else None)
rows=[{"model":{"id":i},"key":tuple(k)} for i,k in job["rows"]]
ranking._apply_superseded_tie_break(job["catalog"],rows)
out["keys"]=[list(row["key"]) for row in rows]
print(json.dumps(out))`;

const NOW = Date.parse("2026-05-10T12:00:00+00:00");
const HOUR = 3_600_000;
const iso = (hours: number): string =>
  `${new Date(NOW + hours * HOUR).toISOString().slice(0, 19)}+00:00`;
const window = (used: number, resetIn: number, seenAgo = 0.5, label = "5h") => ({
  window: label,
  used_percent: used,
  resets_at: iso(resetIn),
  observed_at: iso(-seenAgo),
});

type PoolCase = {
  name: string;
  pool: Record<string, unknown>;
  group?: Record<string, unknown>;
  policy?: string;
  highRisk?: boolean;
  /** The clock of this case, in place of `NOW`. */
  now?: number;
};

/** A day before each monthly reset, so the month's length shows in the spare capacity. */
const MONTHLY: PoolCase[] = [
  "2026-03-31T00:00:00+00:00",
  "2026-03-28T00:00:00+00:00",
  "2026-03-01",
  "2028-03-29T00:00:00+00:00",
  "2028-03-31T00:00:00+00:00",
  "2100-03-30T00:00:00+00:00",
  "2027-01-01T00:00:00+00:00",
  "2027-01-31 12:00",
  "2026-05-31T23:59:59-11:00",
  "2026-05-01T00:30:00+14:00",
  "0001-01-15T00:00:00+00:00",
].map((resets) => {
  const now = Date.parse(resets.slice(0, 10) + "T00:00:00Z") - 24 * 3_600_000;
  const observed = new Date(now - 360_000).toISOString().slice(0, 19) + "+00:00";
  const seen = { window: "monthly", used_percent: 30, observed_at: observed };
  return {
    name: `a monthly window up to ${resets}`,
    now,
    pool: { id: "a", ...seen, resets_at: resets },
  };
});

const POOLS: PoolCase[] = [
  ...MONTHLY,
  {
    name: "metered budget projection",
    pool: {
      id: "a",
      pay_per_use: true,
      budget_usd: 100,
      budget_window: "5h",
      windows: [{ ...window(5, 2), spent_usd: 75 }],
    },
  },

  { name: "idle pool", pool: { id: "a" } },
  { name: "well within its window", pool: { id: "a", windows: [window(10, 2)] } },
  { name: "over the elapsed share", pool: { id: "a", windows: [window(90, 4)] } },
  {
    name: "over only the plain margin",
    pool: { id: "a", ...window(27.5, 4.1, 0) },
    highRisk: true,
  },
  { name: "projected into the reserve", pool: { id: "a", windows: [window(78, 0.2)] } },
  {
    name: "the reserve is waived for high risk",
    pool: { id: "a", windows: [window(86, 0.2)] },
    highRisk: true,
  },
  { name: "spare capacity near a reset", pool: { id: "a", windows: [window(20, 0.5)] } },
  ...["fast", "fast-when-approved", "ultrafast"].map((tier) => ({
    name: "no surplus for declared " + tier,
    pool: { id: "a", service_tier: tier, windows: [window(20, 0.5)] },
  })),
  { name: "a stale reading", pool: { id: "a", windows: [window(20, 0.5, 3)] } },
  { name: "a manual reset", pool: { id: "a", manual_reset: true, windows: [window(99, 4)] } },
  { name: "an informational window", pool: { id: "a", ...window(99, 4), informational: true } },
  { name: "an unprobed scope", pool: { id: "a", unprobed: true, ...window(99, 4) } },
  { name: "a weekly alias", pool: { id: "a", windows: [window(20, 10, 0.5, "weekly")] } },
  {
    name: "a separate group",
    pool: { id: "a", ...window(95, 4), groups: [{ name: "g", windows: [window(20, 0.5)] }] },
    group: { name: "g", windows: [window(20, 0.5)] },
  },
  { name: "a cadence renewal", pool: { id: "a", resets: "weekly" } },
  { name: "a dated renewal", pool: { id: "a", resets: iso(30), renews: iso(20) } },
  { name: "an ending plan", pool: { id: "a", policy: "ending", renews: iso(50), resets: "5h" } },
  { name: "a past renewal", pool: { id: "a", resets_at: iso(-1) } },
  {
    name: "a group renewal",
    pool: { id: "a", resets_at: iso(2) },
    group: { name: "g", resets_at: iso(9) },
  },
  {
    name: "an empty group of separate pools",
    pool: { id: "antigravity", ...window(20, 0.5) },
    group: {},
  },
];

const PARTITIONS = [
  { id: "antigravity" },
  { id: "Antigravity" },
  { id: "antigravity", probe: {} },
  { id: "antigravity", probe: { kind: null } },
  { id: "antigravity", probe: { kind: "" } },
  { id: "antigravity", probe: { kind: "codex" } },
  { id: "antigravity", policy: "avoid" },
  { id: "antigravity", pay_per_use: true },
  { id: "gemini" },
  { id: "x", probe: { kind: "antigravity" } },
  { id: "x", policy: "avoid", probe: { kind: "antigravity" } },
  { id: "x", groups: [{ window: "5h" }] },
  { id: "x", groups: [{ name: "g" }] },
];

const model = (id: string, family: string, more: object = {}) => ({ id, family, ...more });
const AUTHOR = model("alpha-2", "alpha", { aliases: ["al2"], name: "Alpha 2" });
const MODELS = [
  model("beta-1", "beta"),
  model("alpha-1", "alpha"),
  model("alpha-2", "alpha"),
  model("alpha-2-mini", "alpha"),
  model("alpha-3", "alpha", { aliases: ["al2"] }),
  model("beta-2", "beta", { aliases: ["alpha.2"] }),
  model("beta-3", "beta", { coordinator: true }),
  model("beta-4", ""),
  model("alpha-4", "alpha", { _review_vouched: false }),
  model("Alpha_2", "beta"),
  model("beta-5-latest", "beta", { aliases: ["alpha-2-20260101"] }),
  // Routed, compound and effort-suffixed spellings.
  model("vendor/beta-6", "beta"),
  model("beta-7", "beta", { aliases: ["router/alpha-2:free"] }),
  model("beta-8", "beta", { aliases: ["beta-8 and alpha-2"] }),
  model("beta-9", "beta", { aliases: ["beta-9 @ high", "host:beta-9-mini"] }),
];

const CATALOG = {
  models: [
    { id: "new", replaces: "mid" },
    { id: "mid", replaces: "old" },
    { id: "loop", replaces: "loop" },
  ],
};
const key = (cost: number, score: number) => [0, 0, 0, 0, 2, 0, 1, cost, 3, 9, 0, score];
const ROWS: [string, number[]][] = [
  ["old", key(1, 40)],
  ["new", key(1, 42)],
  ["loop", key(1, 43)],
  ["other", key(2, 44)],
];

function yaml(value: unknown): YamlValue {
  if (Array.isArray(value)) return value.map(yaml);
  if (typeof value !== "object" || value === null) return value as YamlValue;
  return new Map(Object.entries(value).map(([name, one]) => [name, yaml(one)]));
}
const map = (value: object): YamlMap => yaml(value) as YamlMap;

function python(): {
  pools: {
    over: boolean;
    plain: boolean;
    reserve: number;
    surplus: number;
    reset: number | null;
  }[];
  stages: (number | null)[];
  keys: number[][];
  partitions: boolean[];
} {
  const job = {
    now: NOW,
    pools: POOLS.map((one) => ({ ...one, policy: "normal", highRisk: one.highRisk === true })),
    author: AUTHOR,
    models: MODELS,
    rows: ROWS,
    catalog: CATALOG,
    partitions: PARTITIONS,
  };
  const run = spawnSync("python3", ["-I", "-c", ORACLE, scripts], {
    encoding: "utf8",
    input: JSON.stringify(job),
  });
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout) as ReturnType<typeof python>;
}

const oracle = python();

for (const [at, one] of POOLS.entries())
  void test(`pacing: ${one.name}`, () => {
    const want = oracle.pools[at];
    assert.ok(want);
    const now = { ms: one.now ?? NOW, offsetMinutes: 0 };
    const pool = map(one.pool);
    const group = one.group === undefined ? undefined : map(one.group);
    let got: ReturnType<typeof pacing> | undefined;
    const offer = { highRisk: one.highRisk === true, policy: "normal", spends: true };
    const run = guarded(() => {
      got = pacing(pool, group, now, offer);
      return handled(0, []);
    });
    const reason = run.kind === "defer" ? run.reason : "";
    assert.equal(reason, "");
    assert.equal(Boolean(got?.aware), want.over);
    assert.equal(Boolean(got?.flat), want.plain);
    assert.equal(got?.penalty, want.reserve);
    assert.equal(got.surplus, want.surplus);
    const ending = pool.get("policy") === "ending";
    const reset = nextReset(pool, group, ending, now);
    assert.equal(reset, want.reset ?? Infinity);
  });

void test("which pools split into separate quota groups", () => {
  const got = PARTITIONS.map((one) => partitions(map(one)));
  assert.deepEqual(got, oracle.partitions);
});

void test("which models may review the author, and in what order of preference", () => {
  const got = MODELS.map((one) => {
    let stage: number | null = null;
    const vouched = { _review_vouched: true, ...one };
    const run = guarded(() => {
      stage = stageOf(map({ _review_vouched: true, ...AUTHOR }), map(vouched)) ?? null;
      return handled(0, []);
    });
    assert.equal(run.kind, "handled");
    return stage;
  });
  assert.deepEqual(got, oracle.stages);
});

void test("a successor takes the tie from what it replaces", () => {
  const rows = ROWS.map(([id, sort]) => ({ id, key: [...sort] }) as Row);
  supersede(map(CATALOG), rows);
  assert.deepEqual(
    rows.map((row) => row.key),
    oracle.keys,
  );
});
