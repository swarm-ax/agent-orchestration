import { assets, flags, lines, receipt, round, runCases } from "./verdict-harness.process.test.ts";

const ref = "#12";
const identity = { version: 1, kind: "unverified", item_kind: "unknown", item_id: "12", claim: "" };
const selection = receipt({
  ref,
  role: "orchestrator",
  complexity: null,
  risk: null,
  rubric: { size: 1, uncertainty: 1, deps: 1, consequences: 1, verification: 1, coordination: 1 },
  exact_shorthand: true,
  ref_identity: identity,
});
const ledger = lines(selection);
const mark = [{ reader: "dispatch", current: "same", shadow: "unresolved" }];
const elsewhere = [
  "dispatch-check",
  "select",
  "select-receipt",
  "review-round",
  "review-cap",
  "escalate",
  "friction",
  "merge-review-chain",
].map((event, index) => ({
  event,
  ts: "2026-03-02T11:30:00+00:00",
  repo: "r",
  ref: "topic-a",
  run_id: `shadowed-${String(index)}`,
  round: 1,
  ref_shadow: mark,
}));

await runCases([
  {
    name: "exact shorthand orchestrator with an auto-activating policy and cache disabled",
    ledger,
    args: flags({ "--ref": ref }),
    policy: "High risk: class:auto-activating; db/migrations/**",
    env: { AO_LEDGER_CACHE: "0" },
    strictState: true,
  },
  {
    name: "exact shorthand orchestrator with an auto-activating policy and cache enabled",
    ledger,
    args: flags({ "--ref": ref }),
    policy: "High risk: class:auto-activating; db/migrations/**",
    strictState: true,
    oracleOnlyCache: "identity",
  },
  {
    name: "exact shorthand orchestrator binds a verified turn",
    ledger,
    strictState: true,
    oracleOnlyCache: "identity",
    args: flags({
      "--ref": ref,
      "--role": "orchestrator",
      "--complexity": "standard",
      "--risk": "low",
    }),
  },
  {
    name: "exact shorthand orchestrator binds from an observed file",
    ledger,
    args: flags({
      "--ref": ref,
      "--observed": "../home/observed.json",
      "--worker-run": null,
      "--provider": null,
      "--model": null,
      "--effort": null,
      "--service-tier": null,
      "--harness": "t3",
    }),
    files: {
      "observed.json": JSON.stringify({
        childRunId: "run-1",
        childThreadId: "worker-1",
        providerInstanceId: "claude",
        model: "claude-opus-5-5",
        options: [{ id: "effort", value: "high" }],
      }),
      "assets.yaml": assets.replace("    models:", "    kind: claude\n    models:"),
    },
  },
  {
    name: "exact shorthand orchestrator inherits a legacy receipt identity",
    ledger: lines({ ...selection, ref_identity: undefined }),
    args: flags({ "--ref": ref }),
  },
  {
    name: "exact shorthand orchestrator retains a nonnumeric label",
    ledger: lines({ ...selection, ref: "#topic", ref_identity: { ...identity, item_id: "" } }),
    args: flags({ "--ref": "#topic" }),
  },
  {
    name: "exact shorthand orchestrator refuses an omitted turn",
    ledger,
    args: flags({ "--ref": ref, "--worker-run": null }),
  },
  {
    name: "exact shorthand orchestrator refuses another shorthand",
    ledger,
    args: flags({ "--ref": "12" }),
  },
  {
    name: "exact shorthand orchestrator refuses another repository",
    ledger,
    args: flags({ "--ref": ref }),
    repoName: "other",
  },
  {
    name: "exact shorthand orchestrator refuses a conflicting role",
    ledger,
    args: flags({ "--ref": ref, "--role": "reviewer" }),
  },
  {
    name: "exact shorthand orchestrator defers possible forge identity conflict",
    ledger: lines(selection, round({ repo: "other", round: 1, result: "findings" })),
    args: flags({ "--ref": ref }),
    defers: true,
  },
  {
    name: "exact shorthand orchestrator reads past another receipt for the same item",
    ledger: lines(selection, { ...selection, run_id: "sel-0" }),
    args: flags({ "--ref": ref }),
    strictState: true,
    oracleOnlyCache: "identity",
  },
  {
    name: "exact shorthand orchestrator defers a bound replay",
    ledger,
    before: flags({ "--ref": ref }),
    args: flags({ "--ref": ref }),
    defers: true,
  },
  {
    name: "exact shorthand orchestrator reads past shadowed rows of other items",
    ledger: lines(selection, ...elsewhere),
    args: flags({ "--ref": ref }),
    strictState: true,
    oracleOnlyCache: "identity",
  },
  {
    name: "exact shorthand orchestrator defers a damaged shadow mark",
    ledger: lines(selection, { ...elsewhere[0], ref_shadow: "unresolved" }),
    args: flags({ "--ref": ref }),
    defers: true,
  },
  {
    name: "exact shorthand orchestrator reads past a shadowed row naming the item",
    ledger: lines(selection, { ...elsewhere[0], ref }),
    args: flags({ "--ref": ref }),
    strictState: true,
    oracleOnlyCache: "identity",
  },
  {
    name: "exact shorthand final range remains deferred",
    ledger: lines({
      ...selection,
      role: "reviewer",
      complexity: "standard",
      risk: "low",
      rubric: null,
      base: "a".repeat(40),
      head: "b".repeat(40),
    }),
    args: [
      ...flags({ "--ref": ref }),
      "--final-review",
      "--base",
      "a".repeat(40),
      "--head",
      "b".repeat(40),
    ],
    defers: true,
  },
]);
