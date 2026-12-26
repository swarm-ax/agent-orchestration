import { board, runCases, tick, type Case } from "./harness.process.test.ts";

// T3a differential tests against the real orch.py:
// 1. `tick --mine` with no child plans (snapshot and `--from t3`), filtering observations/alerts/holds.
// 2. Child discovery: `Reports to:` header and delegated open threads defer; `done` / `hecho` do not.
// 3. `supervision.child_health: off` (assets.yaml) and `Supervision: {"child_health": "off"}` (policy)
//    disable child health so both `tick --mine` and `board --mine` answer natively even with children.
const NOW = ["--now", "2026-03-04T05:06:07Z"];
const OLD = "2026-03-04T01:00:00Z";
const FRESH = "2026-03-04T05:00:00Z";
const POLICY = ".agents/orchestration.md";
const header = "| ID | Item | State | Needs owner | Threads |";
const rule = "| --- | --- | --- | --- | --- |";
const row = (id: string, state: string, threads = ""): string =>
  `| ${id} | ${id} title | ${state} | no | ${threads} |`;

const plan = (owner: string | null, rows: string[], reportsTo?: string): string =>
  [
    "# plan",
    "",
    "## Current state",
    "",
    ...(owner === null ? [] : [`- Owner thread: ${owner}`]),
    ...(reportsTo === undefined ? [] : [`- Reports to: ${reportsTo}`]),
    "",
    "### Items",
    header,
    rule,
    ...rows,
    "",
  ].join("\n");

type Thread = Record<string, unknown>;
const thread = (id: string, outcome: string, at = OLD): Thread => ({
  id,
  status: "idle",
  last_run_outcome: outcome,
  last_activity_at: at,
});

function batch(
  name: string,
  args: string[],
  plans: Record<string, string>,
  threads: Thread[],
  extra: Partial<Case> = {},
): Case {
  const home: Record<string, string> = {
    ...Object.fromEntries(Object.entries(plans).map(([slug, text]) => [`plans/${slug}.md`, text])),
    ...extra.home,
  };
  return tick(name, [...args, "--snapshot", "s.json", ...NOW], {
    ...extra,
    files: { "s.json": JSON.stringify({ threads }), ...extra.files },
    home,
    mutates: extra.defers !== true,
  });
}

function t3Listing(
  name: string,
  args: string[],
  plans: Record<string, string>,
  threads: Record<string, unknown>[],
  extra: Partial<Case> = {},
): Case {
  const home: Record<string, string> = {
    ...Object.fromEntries(Object.entries(plans).map(([slug, text]) => [`plans/${slug}.md`, text])),
    ...extra.home,
  };
  return tick(name, ["--from", "t3", "page.json", ...args, ...NOW], {
    ...extra,
    files: { "page.json": JSON.stringify({ threads, hasMore: false }), ...extra.files },
    home,
    mutates: extra.defers !== true,
  });
}

function boardCase(
  name: string,
  args: string[],
  plans: Record<string, string>,
  extra: Partial<Case> = {},
): Case {
  const home: Record<string, string> = {
    ...Object.fromEntries(Object.entries(plans).map(([slug, text]) => [`plans/${slug}.md`, text])),
    ...extra.home,
  };
  return board(name, [...args, ...NOW], {
    ...extra,
    home,
    mutates: extra.defers !== true,
  });
}

const childByHeader = {
  parent: plan("owner-1", [row("a-1", "in progress", "t-1")]),
  child: plan("child-1", [row("c-1", "in progress", "t-2")], "owner-1"),
};

const childByDelegation = {
  parent: plan("owner-1", [row("a-1", "in progress", "child-1")]),
  child: plan("child-1", [row("c-1", "in progress", "t-2")]),
};

const cases: Case[] = [
  // 1. `tick --mine` without children answers natively.
  batch(
    "tick --mine filters to own alerts and uses follow recovery steps",
    ["--mine", "owner-1"],
    {
      mine: plan("owner-1", [row("a-1", "in progress", "t-1")]),
      other: plan("owner-2", [row("b-1", "in progress", "t-2")]),
    },
    [thread("t-1", "completed"), thread("t-2", "failed")],
  ),
  batch(
    "tick --mine with no matching owner plans reports no in-progress items",
    ["--mine", "owner-3"],
    {
      other: plan("owner-2", [row("b-1", "in progress", "t-2")]),
    },
    [thread("t-2", "failed")],
  ),
  t3Listing(
    "tick --from t3 --mine without children answers natively",
    ["--mine", "owner-1"],
    {
      mine: plan("owner-1", [row("a-1", "in progress", "t-1")]),
    },
    [{ id: "t-1", status: "idle", updatedAt: FRESH, latestTurn: { state: "completed" } }],
  ),

  // 2. Child discovery: header and open delegated threads defer; done/hecho do not.
  batch(
    "tick --mine defers when a child plan reports to coordinator",
    ["--mine", "owner-1"],
    childByHeader,
    [thread("t-1", "completed")],
    { defers: true },
  ),
  batch(
    "tick --mine defers when a child plan is delegated via an open item",
    ["--mine", "owner-1"],
    childByDelegation,
    [thread("child-1", "completed")],
    { defers: true },
  ),
  batch(
    "tick --mine ignores delegated child when parent item is done",
    ["--mine", "owner-1"],
    {
      parent: plan("owner-1", [row("a-1", "done", "child-1")]),
      child: plan("child-1", [row("c-1", "in progress", "t-2")]),
    },
    [thread("t-2", "completed")],
  ),
  batch(
    "tick --mine ignores delegated child when parent item is hecho",
    ["--mine", "owner-1"],
    {
      parent: plan("owner-1", [row("a-1", "hecho", "child-1")]),
      child: plan("child-1", [row("c-1", "in progress", "t-2")]),
    },
    [thread("t-2", "completed")],
  ),

  // 3. Disabling child health in assets.yaml or policy lets both tick and board answer natively.
  batch(
    "tick --mine answers natively with children when assets sets child_health: off",
    ["--mine", "owner-1"],
    childByHeader,
    [thread("t-1", "completed")],
    {
      home: { "assets.yaml": "preferences:\n  supervision:\n    child_health: off\n" },
    },
  ),
  batch(
    "tick --mine answers natively with children when policy sets Supervision child_health off",
    ["--mine", "owner-1"],
    childByHeader,
    [thread("t-1", "completed")],
    {
      files: { [POLICY]: '# Policy\n\n- Supervision: {"child_health": "off"}\n' },
    },
  ),
  boardCase(
    "board --mine answers natively with children when assets sets child_health: off",
    ["--mine", "owner-1"],
    childByHeader,
    {
      home: { "assets.yaml": "preferences:\n  supervision:\n    child_health: off\n" },
    },
  ),
  boardCase(
    "board --mine answers natively with children when policy sets Supervision child_health off",
    ["--mine", "owner-1"],
    childByHeader,
    {
      home: { "assets.yaml": "preferences: {}\n" },
      files: { [POLICY]: '# Policy\n\n- Supervision: {"child_health": "off"}\n' },
    },
  ),
  boardCase(
    "board --mine ignores delegated child when parent item is hecho",
    ["--mine", "owner-1"],
    {
      parent: plan("owner-1", [row("a-1", "hecho", "child-1")]),
      child: plan("child-1", [row("c-1", "in progress", "t-2")]),
    },
  ),
  boardCase(
    "board --mine defers when a child plan reports to coordinator",
    ["--mine", "owner-1"],
    childByHeader,
    { defers: true },
  ),
  batch(
    "tick --mine defers when an invalid report_progress drops child_health off",
    ["--mine", "owner-1"],
    childByHeader,
    [thread("t-1", "completed")],
    {
      files: {
        [POLICY]:
          '# Policy\n\n- Supervision: {"child_health": "off", "report_progress": "bogus"}\n',
      },
      defers: true,
    },
  ),
  boardCase(
    "board --mine defers when an invalid report_progress drops child_health off",
    ["--mine", "owner-1"],
    childByHeader,
    {
      files: {
        [POLICY]:
          '# Policy\n\n- Supervision: {"child_health": "off", "report_progress": "bogus"}\n',
      },
      defers: true,
    },
  ),
];

void runCases(cases);
