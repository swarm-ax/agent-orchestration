import { board, runCases, tick, type Case } from "./harness.process.test.ts";

// T3b differential tests against the real orch.py: the child-health summary of `tick --mine` and
// `board --mine` over the ledger (caps, escalations, friction, review rounds, items done and open).
const NOW = ["--now", "2026-03-04T05:06:07Z"];
const TS = "2026-03-04T02:00:00+00:00";
const POLICY = ".agents/orchestration.md";

const header = "| ID | Item | State | Needs owner | Threads | PR / Issue | Updated |";
const rule = "| --- | --- | --- | --- | --- | --- | --- |";
const row = (id: string, state: string, ref = "", updated = "", threads = ""): string =>
  `| ${id} | ${id} title | ${state} | no | ${threads} | ${ref} | ${updated} |`;

const plan = (owner: string, rows: string[], reportsTo?: string, repo = "acme/demo"): string =>
  [
    "# plan",
    "",
    "## Current state",
    "",
    `- Owner thread: ${owner}`,
    ...(reportsTo === undefined ? [] : [`- Reports to: ${reportsTo}`]),
    ...(repo === "" ? [] : [`- Repo: ${repo}`]),
    "",
    "### Items",
    header,
    rule,
    ...rows,
    "",
  ].join("\n");

const parent = plan("owner-1", [row("a-1", "in progress", "", "", "t-1")], undefined, "");
const family = (rows: string[]): Record<string, string> => ({
  parent,
  child: plan("child-1", rows, "owner-1"),
});

const rows = [
  row("c-1", "in progress", "#1"),
  row("c-2", "bloqueado: ci", "#2"),
  row("c-3", "done", "#3", "2026-03-04T01:00:00Z"),
  row("c-4", "merged", "#4", "2026-02-01T01:00:00Z"),
  row("c-5", "in progress; see other/repo#9", "#5-7"),
  row("c-6", "done", "[#8](https://github.com/acme/demo/pull/8)", "2026-03-03"),
];

const at = (event: string, fields: Record<string, unknown>): Record<string, unknown> => ({
  event,
  ts: TS,
  repo: "demo",
  ...fields,
});
const forge = (number: number, kind = "pr"): Record<string, unknown> => ({
  version: 1,
  kind,
  authority: "github.com",
  repo_path: "acme/demo",
  item_id: String(number),
  proof: { fetch: "github.com/acme/demo" },
});
const local = (id: string): Record<string, unknown> => ({
  version: 1,
  kind: "local",
  namespace: "demo",
  local_id: id,
});
const round = (ref: string, run: string, extra: Record<string, unknown> = {}) =>
  at("review-round", {
    ref,
    run_id: run,
    patch_id: run,
    result: "findings",
    finding_classes: { correctness: 1 },
    ...extra,
  });

const jsonl = (entries: readonly unknown[]): string =>
  entries.map((entry) => (typeof entry === "string" ? entry : JSON.stringify(entry))).join("\n") +
  "\n";

const frictions = [
  at("friction", { ref: "PR-1", signature: "gate:tool:slow" }),
  at("friction", { ref: "#2", signature: "gate:tool:slow" }),
  at("friction", { ref: "#2", signature: "gate:tool:once" }),
  at("friction", { ref: "#3", signature: "not a signature" }),
  at("friction", { ref: "other/repo#9", signature: "a:b:c" }),
  at("friction", { ref: "acme/demo#5", signature: "a:b:c" }),
  at("friction", { ref_identity: forge(6), signature: "d:e:f" }),
  at("friction", { ref_identity: local("PR-7"), signature: "d:e:f" }),
  at("friction", { ref: "github.com/acme/demo#8", signature: "g:h:i" }),
  at("friction", { ref: "https://github.com/acme/demo/pull/8", signature: "g:h:i" }),
  at("friction", { ref_identity: forge(1, "unknown"), signature: "j:k:l" }),
  at("friction", { ref: "#99", signature: "j:k:l" }),
  "{broken",
  { event: "friction", ts: "2026-03-01T00:00:00+00:00", ref: "#1", signature: "z:z:z" },
  { event: "friction", ts: "soon", ref: "#1", signature: "z:z:z" },
  { event: "friction", ref: "#1", signature: "z:z:z" },
];
const caps = [
  at("review-cap", { ref: "#3", decision: "land" }),
  at("review-cap", { ref: "#2" }),
  at("review-cap", { ref: "#1", decision: "close-and-redesign" }),
  at("review-cap", { ref: "#4" }),
  at("review-cap", { ref: "#5" }),
];
const escalations = [
  at("escalate", { ref: "#1", cause: "rework" }),
  at("escalate", { ref: "#1", cause: "status" }),
  at("escalate", { ref: "#2", findings: 3 }),
  at("escalate", { ref: "#5", findings: 2 }),
  at("escalate", { ref: "#5", findings: 3.5 }),
  at("escalate", { ref: "#3", cause: "rework" }),
];
const rounds = [
  round("#3", "r-1"),
  round("#3", "r-2"),
  round("#3", "r-3"),
  round("#1", "r-4", { result: "design-gap" }),
  round("#6", "r-5", { result: "clean", finding_classes: {} }),
  round("#4", "r-6", { result: "design-gap" }),
  round("#2", "r-7"),
  round("#2", "r-7", { result: "clean", finding_classes: {} }),
];

const thread = { id: "t-1", status: "idle", last_run_outcome: "completed", last_activity_at: TS };
type Extra = Partial<Case> & { ledger?: readonly unknown[]; assets?: string };

const home = (plans: Record<string, string>, extra: Extra): Record<string, string> => ({
  ...Object.fromEntries(Object.entries(plans).map(([slug, text]) => [`plans/${slug}.md`, text])),
  ...(extra.ledger === undefined ? {} : { "ledger.jsonl": jsonl(extra.ledger) }),
  ...(extra.assets === undefined ? {} : { "assets.yaml": extra.assets }),
  ...extra.home,
});
function batch(name: string, plans: Record<string, string>, extra: Extra = {}): Case {
  const args = ["--mine", "owner-1", ...(extra.args ?? []), "--snapshot", "s.json", ...NOW];
  return tick(name, args, {
    ...extra,
    args,
    files: { "s.json": JSON.stringify({ threads: [thread] }), ...extra.files },
    home: home(plans, extra),
    mutates: extra.defers !== true,
  });
}

function view(name: string, plans: Record<string, string>, extra: Extra = {}): Case {
  const args = ["--mine", "owner-1", ...(extra.args ?? []), ...NOW];
  return board(name, args, {
    ...extra,
    args,
    home: home(plans, { assets: "preferences: {}\n", ...extra }),
    mutates: extra.defers !== true,
  });
}

const quiet = "preferences:\n  review:\n    max_rounds: 3\n";
const strict =
  "preferences:\n  supervision:\n    child_health:\n      cap_closures: 9\n      repeat_friction: 3\n      escalations: 9\n";
const long = "preferences:\n  supervision:\n    child_health:\n      window_hours: 200\n";

const cases: Case[] = [
  batch("t3b no ledger counts the items", family(rows)),
  batch("t3b friction signatures join rows by every ref spelling", family(rows), {
    ledger: frictions,
  }),
  batch("t3b review caps ask for a redesign", family(rows), { ledger: caps }),
  batch("t3b escalations", family(rows), { ledger: escalations }),
  batch("t3b review rounds at the cap", family(rows), { ledger: rounds, assets: quiet }),
  batch("t3b everything together with --full", family(rows), {
    ledger: [...frictions, ...caps, ...escalations, ...rounds],
    args: ["--full"],
  }),
  batch("t3b asset thresholds silence the alert", family(rows), {
    ledger: [...frictions, ...caps, ...escalations],
    assets: strict,
  }),
  batch("t3b a float threshold is Python's", family(rows), {
    ledger: caps,
    assets: "preferences:\n  supervision:\n    child_health:\n      cap_closures: 1.0\n",
    defers: true,
  }),
  batch("t3b asset window admits older rows", family(rows), { ledger: frictions, assets: long }),
  batch("t3b policy overrides the asset thresholds", family(rows), {
    ledger: [...caps, ...escalations],
    assets: strict,
    files: { [POLICY]: '# Policy\n\n- Supervision: {"child_health": {"cap_closures": 1}}\n' },
  }),
  batch("t3b policy enables what the assets turn off", family(rows), {
    assets: "preferences:\n  supervision:\n    child_health: off\n",
    files: { [POLICY]: '# Policy\n\n- Supervision: {"child_health": {"cap_closures": 1}}\n' },
  }),
  batch("t3b an invalid policy object keeps the assets off", family(rows), {
    assets: "preferences:\n  supervision:\n    child_health: off\n",
    files: { [POLICY]: '# Policy\n\n- Supervision: {"child_health": {"window_hours": 0}}\n' },
  }),
  batch("t3b review options of the repository policy", family(rows), {
    ledger: rounds,
    files: { [POLICY]: '# Policy\n\n- Review-options: {"max_rounds": 9}\n' },
  }),
  batch(
    "t3b two children and a long name",
    {
      ...family(rows),
      second: plan("c".repeat(80), [row("s-1", "in progress", "#1")], "owner-1"),
    },
    { ledger: [...caps, ...frictions] },
  ),
  batch(
    "t3b the health action follows the pause hold",
    {
      ...family(rows),
      parent: parent + '\n<!-- orch:paused {"plan":"waiting"} -->\n',
    },
    { ledger: caps },
  ),
  batch(
    "t3b unobserved threads size their refresh after the health action",
    {
      ...family(rows),
      parent: plan(
        "owner-1",
        Array.from({ length: 6 }, (_, n) =>
          row(`a-${n}`, "in progress", "", "", `unobserved-thread-number-${n}`),
        ),
        undefined,
        "",
      ),
    },
    { ledger: caps },
  ),
  batch("t3b a range-diff round defers", family(rows), {
    ledger: [round("#1", "r-1", { scope: "range-diff" })],
    defers: true,
  }),
  batch("t3b an unmodelled URL ref defers", family(rows), {
    ledger: [at("friction", { ref: "https://example.com/x/y/-/issues/1", signature: "a:b:c" })],
    defers: true,
  }),
  batch("t3b a split ledger defers", family(rows), {
    ledger: caps,
    home: { "ledger.jsonl.order": "" },
    defers: true,
  }),
  view("t3b no ledger", family(rows)),
  view("t3b caps, escalations and rounds", family(rows), {
    ledger: [...caps, ...escalations, ...rounds],
  }),
  view("t3b full rows", family(rows), { ledger: caps, args: ["--full"] }),
  view("t3b friction defers on the board", family(rows), { ledger: frictions, defers: true }),
];

void runCases(cases);
