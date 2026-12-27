import {
  assets,
  flags,
  lines,
  NOW,
  receipt,
  ref,
  rounds,
  runCases,
  type Case,
} from "./verdict-harness.process.test.ts";

const risk = "High risk: class:auto-activating; db/migrations/**";
const withReview = (options: Record<string, unknown>): string =>
  `${risk}\n- Review-options: ${JSON.stringify(options)}`;

const cases: Case[] = [
  ...[
    'Usage: {"flag_unapproved_fast":true}',
    'Worktrees: {"retire":"auto"}',
    'Release: {"notify":"all"}',
    'Supervision: {"report_progress":"always"}',
    'Tick: {"interval_minutes":2}',
    'Ledger: {"usage_enabled":true}',
    'Board: {"stale_hours":3}',
    "Prod-remote: origin",
    'Merged-result check: ["npm","test"]',
    'Merged-result env: ["FOO"]',
  ].map((policy) => ({ name: `typed field ${policy}`, policy })),
  ...[
    'Usage: {"flag_unapproved_fast":"yes"}',
    'Worktrees: {"min_idle_hours":-1}',
    'Release: {"notify":"sometimes"}',
    'Supervision: {"report_progress":"never"}',
    'Tick: {"interval_minutes":0}',
    'Ledger: {"usage_enabled":1}',
    'Board: {"stale_hours":0}',
    "Prod-remote: bad..name",
    "Merged-result check: []",
    'Merged-result env: ["not-valid"]',
  ].map((policy) => ({ name: `invalid typed field ${policy}`, policy, defers: true })),
  { name: "auto-activating high risk and explicit globs", policy: risk },
  {
    name: "auto-activating class with padding on an implementer receipt",
    ledger: lines(receipt({ role: "implementer" })),
    policy: "High risk: db/migrations/**; class:  auto-activating",
  },
  {
    name: "auto-activating policy on a stale receipt",
    ledger: lines(receipt({ ts: "2026-03-01T11:00:00+00:00" })),
    policy: risk,
    env: { AO_LEDGER_CACHE: "1" },
  },
  {
    name: "auto-activating policy on a missing receipt",
    ledger: "",
    policy: risk,
    env: { AO_LEDGER_CACHE: "1" },
  },
  {
    name: "auto-activating exclusions and independent review configuration",
    policy: withReview({
      max_rounds: 2,
      auto_activating_exclude: [".github/**", "tests/fixtures/*.yml"],
      cross_family_high_risk: "strict",
    }),
    ledger: lines(receipt({ risk: "high" }), ...rounds(1)),
    args: flags({ "--risk": "high" }),
  },
  {
    name: "auto-activating policy at the review cap",
    policy: withReview({ max_rounds: 1, auto_activating_exclude: [] }),
    ledger: lines(receipt(), ...rounds(1)),
    defers: true,
    refused: true,
  },
  ...["class:auto_activating", "class:Auto-Activating", "Class:auto-activating"].map((item) => ({
    name: `near miss ${item} in an auto-activating policy`,
    policy: `${risk}; ${item}`,
    defers: true,
  })),
  ...[".github/**", ["./.github/**"], ["src/**; docs/**"], ["src/["]].map((value) => ({
    name: `invalid auto-activating exclusion ${JSON.stringify(value)}`,
    policy: withReview({ auto_activating_exclude: value }),
    defers: true,
  })),
  {
    name: "unmodelled review harness scopes with auto-activating",
    policy: withReview({ by_harness: { codex: { cross_family_high_risk: true } } }),
    defers: true,
  },
];

await runCases([
  ...cases.map((spec) => ({
    ...spec,
    strictState: true,
    env: { AO_LEDGER_CACHE: "0", ...spec.env },
  })),
  ...["High risk: db/migrations/**", risk].map((policy): Case => ({
    name: `observed worker receipt with default caching and ${policy}`,
    policy,
    args: [
      "--selection",
      "sel-1",
      "--observed",
      "../home/observed.json",
      "--harness",
      "t3",
      "--ref",
      ref,
      "--now",
      NOW,
    ],
    files: {
      "assets.yaml": assets.replace("    models:", "    kind: claude\n    models:"),
      "observed.json": JSON.stringify({
        childRunId: "run-1",
        childThreadId: "worker-1",
        providerInstanceId: "claude",
        model: "claude-opus-5-5",
        options: [
          { id: "effort", value: "high" },
          { id: "fastMode", value: false },
        ],
      }),
    },
    strictState: true,
    oracleOnlyCache: "selection",
  })),
]);
