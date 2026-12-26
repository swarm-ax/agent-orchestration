import type { Case } from "./reviewer-other-cases.test.ts";

const plan = `# Garden

## Current state

| ID | Item | State | PR / issue | Needs owner | Decisions |
| --- | --- | --- | --- | --- | --- |
| seed | Seed | pending | #7 | no | |
| grow | Grow | pending | #8 | no | |
`;
const item = ["--ref", "seed", "--plan", "p"];
const run = ["--run-id", "seed-run"];
const review = ["--role", "reviewer", ...item];
const implement = ["--role", "implementer", ...item, ...run];
const receipt = "plans/p.md.dispatch.json";
const key = "launch-" + "a".repeat(32);
const paused = (scope: string) => plan + '\n<!-- orch:paused {"' + scope + '":"wait"} -->\n';
// A repeated key keeps its last value, but Python still decodes the first one.
const repeated = (first: string) =>
  paused("item grow").replace('{"', '{"item grow":' + first + ',"');

export const planAnswers: Case[] = [
  { name: "plan item reviewer floor", plan, args: review },
  { name: "plan item implicit reviewer", plan, args: [...item, ...run] },
  { name: "plan item reviewer receipt", plan, args: [...review, "--run-id", "auto"] },
  { name: "plan item implementer", plan, without: "--implementer", args: implement },
  {
    name: "plan item implementer checkout",
    plan,
    without: "--implementer",
    args: [...implement.slice(0, -2), "--run-id", "auto", "--repo", "orchard", "--repo-dir", "."],
  },
  { name: "plan item filename", plan, args: [...review, "--plan", "p.md", ...run] },
  { name: "plan item other pause", plan: paused("item grow"), args: [...review, ...run] },
  {
    name: "plan item repeated pause",
    plan: repeated("9".repeat(300)),
    args: [...review, ...run],
  },
  {
    name: "plan item launch receipt",
    plan,
    args: [...review, ...run],
    home: {
      [receipt]: JSON.stringify({ [key]: { item: "seed", step: "work", state: "pending" } }),
    },
  },
];

export const planDefers: (Case & { reason: string })[] = [
  {
    name: "thread snapshot",
    plan: paused("item grow"),
    home: { "plans/p.threads.json": "{}" },
    reason: "plan pause may depend on a thread snapshot",
  },
  {
    name: "legacy ID",
    plan: plan.replace("| ID |", "| Code |"),
    reason: "open plan and stable item ID required",
  },
  { name: "ref pause", plan: paused("ref #7"), reason: "pause records need ref matching" },
  { name: "missing", reason: "selection plan path needs Python" },
  {
    name: "wrong ID",
    plan: plan.replace("seed", "other"),
    reason: "open plan and stable item ID required",
  },
  {
    name: "duplicate",
    plan: plan.replace("grow", "seed"),
    reason: "open plan and stable item ID required",
  },
  {
    name: "closed",
    plan: plan + "<!-- orch:closed 2026-01-01 -->\n",
    reason: "open plan and stable item ID required",
  },
  { name: "item pause", plan: paused("item seed"), reason: "plan item paused" },
  { name: "plan pause", plan: paused("plan"), reason: "plan item paused" },
  {
    name: "pause int past Python's digit limit",
    plan: repeated("9".repeat(5000)),
    reason: "invalid pause record",
  },
  {
    name: "deeply nested pause",
    plan: repeated("[".repeat(100_000) + "]".repeat(100_000)),
    reason: "invalid pause record",
  },
  {
    name: "decision",
    plan: plan.replace(
      "#7 | no | |",
      '#7 | yes: Ship? | [{"at":"2026-01-01","question":"Ship?","text":"yes"}] |',
    ),
    reason: "an owner decision may be open for this ref",
  },
  {
    name: "broken receipts",
    plan,
    home: { [receipt]: "{" },
    reason: "dispatch receipts need Python",
  },
  {
    name: "invalid receipt",
    plan,
    home: { [receipt]: '{"unknown":{}}' },
    reason: "dispatch receipt needs Python",
  },
  {
    name: "checkout shadow",
    plan,
    home: { "../work/p": plan },
    reason: "selection plan outside the scanned folder",
  },
].map((entry) => ({ ...entry, name: "plan item " + entry.name, args: [...review, ...run] }));
