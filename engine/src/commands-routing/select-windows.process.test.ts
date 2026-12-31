import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import test from "node:test";

import { parseYaml } from "../core/yaml.ts";
import * as models from "../reviewer-selection/entry.ts";
import { paceAdvice } from "./pace-order.ts";
import { implementerOffers } from "./reviewer-rank.ts";
import { selectJournal } from "./select-journal.ts";
import { assets, compare, pool, type Case } from "./select-sandbox.process.test.ts";

const stamp = (minutes: number) =>
  new Date(Date.now() + minutes * 60000).toISOString().slice(0, 19) + "+00:00";
const sample = (used: number, left = 240) =>
  `windows: [{window: 5h, used_percent: ${used}, resets_at: ${stamp(left)}, observed_at: ${stamp(-5)}}]`;
const work = (
  name: string,
  first: string[],
  second: string[],
  prefs = "",
  risk = "low",
  complexity = "standard",
): Case => ({
  name,
  args: [
    "--available",
    "a:claude-opus-5-5,b:claude-opus-5-5",
    "--complexity",
    complexity,
    "--risk",
    risk,
  ],
  assets:
    assets(pool("a", ...first), pool("b", ...second)) +
    (prefs ? "preferences: " + prefs + "\n" : ""),
});
const over = sample(75);
const peer = sample(5, 220);
const surplus = work(
  "surplus wins without handbacks",
  [peer],
  [sample(12, 25)],
  "{quota: {pacing: on}, select: {tie_margin: 0.25, early_handback_limit: 1}}",
);
const cases = [
  { ...surplus, python: "dispatch b/" },
  {
    ...surplus,
    name: "early handback outweighs spare quota",
    env: { AO_LEDGER_CACHE: "0" },
    python: "note: demoted b:claude-opus-5-5@medium",
    home: {
      "ledger.jsonl":
        JSON.stringify({
          event: "complete",
          ts: stamp(-20),
          ref: "item-1",
          run_id: "run-1",
          role: "implementer",
          effective: "b:claude-opus-5-5@medium",
          outcome: "incomplete",
        }) + "\n",
    },
  },
  ...["0", "1", "2"].flatMap((coordination) =>
    ["high", "medium", "low", ""].map((risk) => ({
      name: `orchestrator coordination ${coordination}, risk ${risk || "omitted"}`,
      args: [
        "--role",
        "orchestrator",
        "--coordination",
        coordination,
        "--available",
        "a:claude-opus-5-5,b:claude-opus-5-5",
        ...(risk ? ["--risk", risk] : []),
      ],
      assets:
        assets(pool("a", sample(80, 25)), pool("b", peer)) + "preferences: {quota: {pacing: on}}\n",
      python: "launch the orchestrator on " + (risk === "high" ? "a" : "b") + "/",
    })),
  ),
  work("peer changes the winner", [over], [peer]),
  work("flat penalty", [over], [peer], "{select: {pace_aware: false}}", "low", "hard"),
  work("custom margin", [over], [peer], "{select: {pace_margin_pct: 60}}"),
  work(
    "custom reserve and freshness",
    [sample(80, 25)],
    [peer],
    "{quota: {pacing: on, high_risk_reserve_percent: 30, reading_max_age_minutes: 20}}",
  ),
  work(
    "stale reserve",
    [sample(90, 25)],
    [peer],
    "{quota: {pacing: on, reading_max_age_minutes: 1}}",
  ),
  work(
    "tie margin",
    [sample(19, 25)],
    [sample(14, 25)],
    "{quota: {pacing: on}, select: {tie_margin: 0.25}}",
  ),
  work("manual reset", ["manual_reset: true"], [peer]),
  work("unprobed", [over, "unprobed: true"], [peer]),
  work("high risk", [sample(80, 25)], [peer], "{quota: {pacing: on}}", "high"),
  work(
    "partition",
    ["groups:", "  - name: g", "    models: [claude-opus-5-5]", "    " + over],
    [peer],
  ),
  work(
    "budget",
    [
      "pay_per_use: true",
      "budget_usd: 100",
      "budget_window: monthly",
      `windows: [{spent_usd: 70, resets_at: ${stamp(1800)}, observed_at: ${stamp(-10)}}]`,
    ],
    [peer],
  ),
  ...["ending", "spend-first"].map((policy) =>
    work(policy, [over, "policy: " + policy], [peer], "{quota: {pacing: on}}"),
  ),
  ...["legacy", "advisory", "on"].flatMap((mode) => [
    work(mode + " reserve", [sample(90, 25)], [peer], `{quota: {pacing: ${mode}}}`),
    work(mode + " surplus", [peer], [sample(12, 25)], `{quota: {pacing: ${mode}}}`),
  ]),
];
await compare(cases, [
  {
    ...work(
      "combined cap",
      [over],
      [peer],
      "{quota: {pacing: on}, selection: {total_max_points: 2}}",
    ),
    reason: "assets shape",
  },
  ...[
    "max_concurrent: 1",
    "windows: [{used_percent: true}]",
    "windows: [{used_percent: 101}]",
    "observed_at: false",
  ].map((field) => ({
    ...work(field, [field], [peer]),
    reason: field.startsWith("max_concurrent") ? "instance caps" : "assets shape",
  })),
]);

void test("ranking with a lower effective task floor downshifts the winner", () => {
  const scripts = join(import.meta.dirname, "../../../skills/agent-orchestration/scripts");
  const catalogPath = join(scripts, "../catalog.yaml");
  const catalog = models.loadCatalog(catalogPath, "", () => undefined);
  const resolve = models.resolver(catalog);
  const source = assets(pool("a", over));
  const given = parseYaml(source);
  assert.ok(given instanceof Map);
  const ms = Date.now();
  given.set("preferences", new Map([["tier_floors", new Map([["T2", 50]])]]));
  const { scan } = implementerOffers(
    {
      available: ["a:claude-opus-5-5"],
      implementer: "",
      complexity: "standard",
      risk: "low",
      taskFloor: 30,
      untracked: true,
    },
    {
      assets: given,
      catalog,
      resolve,
      now: { ms, offsetMinutes: 0 },
      plansDir: "",
      ledger: "",
      rows: [],
      pending: [],
      unranked: [],
      journal: selectJournal().journal,
    },
  );
  const advice = paceAdvice(scan.rows, scan.rows[0], (rows) => rows[0]);
  const oracle = spawnSync(
    "python3",
    [
      "-I",
      "-B",
      "-c",
      `import sys,json,datetime
sys.path.insert(0,sys.argv[1])
import orch
now=datetime.datetime.fromtimestamp(int(sys.argv[3])/1000,datetime.timezone.utc)
ctx=orch.RankingContext(orch.load_yaml(open(sys.argv[2]).read()),orch.load_yaml(sys.stdin.read()),now,role="implementer")
rows,notes,_=orch.rank_candidates(["a:claude-opus-5-5"],ctx,floor=50,task_floor=30,floors=orch.FLOORS)
print(json.dumps([rows[0]["effort"],notes]))`,
      scripts,
      catalogPath,
      String(ms),
    ],
    { input: source, encoding: "utf8" },
  );
  assert.equal(oracle.status, 0, oracle.stderr);
  assert.ok(oracle.stdout.includes("downshifted"));
  assert.deepEqual([scan.rows[0]?.effort, advice], JSON.parse(oracle.stdout));
});
