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
const threads = (ids: string, tags: string) =>
  plan
    .replace("Decisions |", "Thread | Thread harnesses |")
    .replace("--- |\n| seed", "--- | --- |\n| seed")
    .replace("#7 | no | |", "#7 | no | | |")
    .replace("#8 | no | |", "#8 | no | " + ids + " | " + tags + " |");
const one = "thread:delegated-task:command%3Amcp%3Aabc";
const two = "01900000-0000-7000-8000-000000000000";
const tags = '{"' + one + '": "t3", "' + two + '": "codex"}';
const paused = (scope: string) => plan + '\n<!-- orch:paused {"' + scope + '":"wait"} -->\n';
// A repeated key keeps its last value, but Python still decodes the first one.
const repeated = (first: string) =>
  paused("item grow").replace('{"', '{"item grow":' + first + ',"');

export const planAnswers: Case[] = [
  {
    name: "owner decision without history",
    plan: plan.replace("#7 | no", "#7 | yes: Ship?"),
    args: review,
  },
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
  {
    name: "plan item writer threads",
    plan: threads(one + ", " + two, tags),
    args: [...review, ...run],
  },
  {
    name: "plan item plural threads",
    plan: threads(one, '{"' + one + '": "t3"}').replace("Thread |", "Threads |"),
    args: implement,
    without: "--implementer",
  },
  { name: "plan item untagged", plan: threads(one, ""), args: review },
  { name: "plan item empty ref", plan: plan.replace("#7", "").replace("#8", "-"), args: review },
  {
    name: "plan item unblocked marker",
    plan: plan + '\n<!-- orch:unblocked {"seed":"2026-01-01T00:00:00Z"} -->\n',
    args: [...review, ...run],
  },
  {
    name: "plan item unblocked marker before table",
    plan: plan.replace(
      "## Current state\n",
      '## Current state\n<!-- orch:unblocked {"seed":"2026-01-01T00:00:00Z","grow":"2026-01-02T00:00:00Z"} -->\n',
    ),
    args: [...review, ...run],
  },
  {
    name: "plan item prose markers outside current state",
    plan:
      plan +
      "\n## Notes\n\nMentions `<!-- orch:paused ... -->`, `<!-- orch:items:start -->`, and `<!-- orch:closed ... -->`.\n",
    args: [...review, ...run],
  },
  {
    name: "plan item unblocked marker trailing whitespace",
    plan: plan + '\n<!-- orch:unblocked {"seed":"2026-01-01T00:00:00Z"} -->   \t\n',
    args: [...review, ...run],
  },
  {
    name: "plan item 32k spaces line",
    plan: plan + "\n" + " ".repeat(32_000) + "note\n",
    args: [...review, ...run],
  },
  {
    name: "plan item fenced marker",
    plan: plan + "\n~~~\n<!-- orch:closed date -->\n~~~\n",
    args: [...review, ...run],
  },
];

const comment = "selection plan contains orchestration metadata";
const sidecar = "selection plan sidecar needs Python";
const cells = "selection plan cells need Python";
const deep = "[".repeat(1100) + "0" + "]".repeat(1100);
export const planDefers: (Case & { reason: string })[] = [
  { name: "noncanonical session", plan: threads("x", '{"x": "codex"}'), reason: cells },
  { name: "unknown column", plan: plan.replace("Decisions", "Special"), reason: cells },
  { name: "duplicate column", plan: plan.replace("Decisions", "State"), reason: cells },
  {
    name: "dependencies",
    plan: plan.replace("Decisions", "After").replace("#8 | no | |", "#8 | no | seed |"),
    reason: cells,
  },
  { name: "snapshot", plan, home: { "plans/p.threads.json": "{}" }, reason: sidecar },
  { name: "valid receipt", plan, home: { [receipt]: "{}" }, reason: sidecar },
  { name: "deep harness JSON", plan: threads(one, deep), reason: cells },
  { name: "compact map", plan: threads("x", '{"x":"t3"}'), reason: cells },
  { name: "unknown thread", plan: threads("y", '{"x": "t3"}'), reason: cells },
  { name: "duplicate tag", plan: threads("x", '{"x": "t3", "x": "t3"}'), reason: cells },
  { name: "duplicate thread", plan: threads("x, x", ""), reason: cells },
  { name: "thread separators", plan: threads("x,y", ""), reason: cells },
  { name: "tag case", plan: threads("x", '{"x": "T3"}'), reason: cells },
  { name: "other decision", plan: plan.replace("#8 | no | |", "#8 | no | [] |"), reason: cells },
  { name: "foreign ref", plan: plan.replace("#8", "repo#8"), reason: cells },
  { name: "bom", plan: "\ufeff" + plan, reason: "selection plan path needs Python" },
  { name: "unrelated pause", plan: paused("item grow"), reason: comment },
  { name: "overlong pause integer", plan: repeated("9".repeat(5000)), reason: comment },
  { name: "nested pause reader stays deferred", plan: repeated(deep), reason: comment },
  { name: "closed", plan: plan + "<!-- orch:closed 2026-01-01 -->\n", reason: comment },
  {
    name: "unblocked plus pause",
    plan:
      plan +
      '\n<!-- orch:unblocked {"seed":"2026-01-01T00:00:00Z"} -->\n<!-- orch:paused {"item seed":"wait"} -->\n',
    reason: comment,
  },
  {
    name: "unblocked plus closed",
    plan:
      plan +
      '\n<!-- orch:unblocked {"seed":"2026-01-01T00:00:00Z"} -->\n<!-- orch:closed 2026-01-01 -->\n',
    reason: comment,
  },
  { name: "malformed unblocked", plan: plan + "\n<!-- orch:unblocked -->\n", reason: comment },
  {
    name: "smuggled second marker",
    plan: plan + '\n<!-- orch:unblocked {} --> <!-- orch:paused {"plan":"wait"} -->\n',
    reason: comment,
  },
  {
    name: "unknown marker in current state",
    plan: plan + "\n<!-- orch:unknown foo -->\n",
    reason: comment,
  },
  {
    name: "unclosed marker in current state",
    plan: plan + "\n<!-- orch:unblocked {\n",
    reason: comment,
  },
  {
    name: "items marker in current state",
    plan: plan + "\n<!-- orch:items:start -->\n",
    reason: comment,
  },
  { name: "missing", reason: "selection plan path needs Python" },
  {
    name: "duplicate",
    plan: plan.replace("grow", "seed"),
    reason: "open plan and stable item ID required",
  },
  {
    name: "wrong ID",
    plan: plan.replace("seed", "other"),
    reason: "open plan and stable item ID required",
  },
  {
    name: "legacy ID",
    plan: plan.replace("| ID |", "| Code |"),
    reason: "open plan and stable item ID required",
  },
  {
    name: "shadow",
    plan,
    home: { "../work/p": plan },
    reason: "selection plan outside the scanned folder",
  },
].map((entry) => ({ ...entry, name: "plan item " + entry.name, args: [...review, ...run] }));
