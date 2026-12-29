// What decides that a retro is due on approval: friction, retro and filing rows, the `retro`
// preferences and the repository's `Retro` policy, as Python reads them (#617 C1-B5a).
import { writeFileSync } from "node:fs";
import { test } from "node:test";

import {
  approves,
  filing,
  friction,
  preferences,
  retro,
  type Row,
  THREE,
  TWELVE,
} from "./retro-advisory-fixture.test.ts";
import { defers, paths, setup } from "./review-only-fixture.test.ts";

type Case = readonly [name: string, rows: readonly Row[], shown?: string];
const PLAIN = [friction("P3"), friction("P3"), friction("P3")];
const closed = [retro("start", 5), retro("done", 4)];
const due = (n: number, tail: string): string => `(${n} new friction row(s)${tail}); run`;

const ROWS: readonly Case[] = [
  ["two plain rows are below the threshold", [friction("P3"), friction("P2")]],
  ["one urgent row is due", [friction("P1")], due(1, ", 1 P1")],
  ["severities no report counts", [friction("x"), friction(null), friction(7)], due(3, "")],
  [
    "non-ASCII text",
    THREE.map((r) => ({ ...r, note: "ñ — 漢", category: "é" })),
    due(3, ", 1 P2, 2 P3"),
  ],
  ["a non-ASCII severity", [friction("Ｐ1"), ...PLAIN], due(4, ", 3 P3")],
  ["rows of another repository", TWELVE.map((r) => ({ ...r, repo: "other" }))],
  ["rows with a signature", TWELVE.map((r) => ({ ...r, signature: "s" }))],
  ["a closed retro resets the count", [...TWELVE, retro("start", 30), retro("done", 29)]],
  [
    "rows a closed retro deferred",
    [...PLAIN, retro("start", 30), retro("done", 29, { deferred: [1, 2, 3] })],
    due(3, ", 3 P3"),
  ],
  ["a running retro", [retro("start", 1), ...TWELVE]],
  ["a retro that stopped running", [retro("start", 9), ...PLAIN], due(3, ", 3 P3")],
  ["the minimum gap holds plain rows", [...closed, ...PLAIN]],
  ["an urgent row passes the minimum gap", [...closed, friction("P0")], due(1, ", 1 P0")],
  ["rows an open filing holds", [...PLAIN, friction("P3"), filing([1, 2], { issue: "#9" })]],
  [
    "a released filing",
    [...PLAIN, filing([1, 2, 3], { issue: "#9", released: true })],
    due(3, ", 3 P3"),
  ],
];
void test("friction, retro and filing rows", async (t) => {
  const fx = setup(t);
  for (const [name, rows, shown] of ROWS) await t.test(name, () => approves(fx, rows, shown));
});

const ALIASES = "repo_aliases:\n      old-demo: demo";
const ROUTED = "upstream_auto: [org/old-demo]";
type Set = readonly [...Case, assets: string];
const SETTINGS: readonly Set[] = [
  ["advise_on_land: true", TWELVE, due(12, ", 4 P2, 8 P3"), preferences("advise_on_land: true")],
  [
    "an advise_on_land that is not a boolean",
    TWELVE,
    due(12, ", 4 P2, 8 P3"),
    preferences('advise_on_land: "no"'),
  ],
  [
    "advise_on_item_done does not count",
    TWELVE,
    due(12, ", 4 P2, 8 P3"),
    preferences("advise_on_item_done: false"),
  ],
  ["bypass_severity", [friction("P2")], due(1, ", 1 P2"), preferences("bypass_severity: medium")],
  ["bypass_severity: off", [friction("P0")], undefined, preferences('bypass_severity: "off"')],
  ["min_gap_hours", [...closed, ...PLAIN], due(3, ", 3 P3"), preferences("min_gap_hours: 1")],
  [
    "rows under an alias",
    TWELVE.map((r) => ({ ...r, repo: "old-demo" })),
    undefined,
    preferences("", ALIASES),
  ],
  [
    "a component routed through an alias",
    PLAIN.map((r) => ({ ...r, repo: "other", component: "skill:old-demo" })),
    due(3, ", 3 P3"),
    preferences(ROUTED, ALIASES),
  ],
  [
    "a component routed away from the repository",
    PLAIN.map((r) => ({ ...r, component: "skill:elsewhere" })),
    undefined,
    preferences("upstream_auto: [org/elsewhere]"),
  ],
];
void test("the retro preferences", async (t) => {
  const fx = setup(t);
  for (const [name, rows, shown, assets] of SETTINGS)
    await t.test(name, () => {
      writeFileSync(fx.assets, assets);
      approves(fx, rows, shown);
    });
});

void test("a repository policy without advice options keeps the preferences", (t) => {
  const fx = setup(t, "org/demo", '- Retro: {"max_groups_per_day": 8}\n');
  approves(fx, TWELVE, due(12, ", 4 P2, 8 P3"));
});

void test("a repository policy that sets advice options matches Python", (t) => {
  for (const [options, shown] of [
    ['{"advise_on_land": false}', undefined],
    ['{"min_gap_hours": 0}', due(1, ", 1 P1")],
  ] as const) {
    const fx = setup(t, "org/demo", `- Retro: ${options}\n`);
    approves(fx, [friction("P1")], shown);
  }
});

void test("what only Python reads defers before any write or lock", async (t) => {
  const fx = setup(t);
  const stamps: readonly [string, Row, string][] = [
    ["a numeric retro stamp", retro("start", 1, { ts: 5 }), "a timestamp that is not text"],
    [
      "deferred lines that are not numbers",
      retro("done", 1, { claim: undefined, deferred: ["1"] }),
      "friction line numbers need Python",
    ],
  ];
  for (const [name, row, reason] of stamps) await t.test(name, () => defers(fx, row, reason));
  const settings: readonly [string, string][] = [
    ['min_gap_hours: "soon"', "retro.min_gap_hours needs Python"],
    ["bypass_severity: weird", "retro.bypass_severity needs Python"],
    ["min_gap_hours: 1.5", "assets need Python to read"],
  ];
  for (const [line, reason] of settings)
    await t.test(line, () => {
      writeFileSync(fx.assets, preferences(line));
      defers(fx, friction("P1"), reason);
    });
  await t.test("a harness overlay that sets retro", () => {
    const overlay =
      "harnesses:\n  codex:\n    preferences:\n      retro:\n        min_gap_hours: 1\n";
    writeFileSync(fx.assets, preferences("") + overlay);
    defers(fx, friction("P1"), "harness overlays");
  });
});

void test("an invalid minimum gap defers before any write or lock while the reminder is off", (t) => {
  const fx = setup(t);
  writeFileSync(fx.assets, preferences("advise_on_land: false\n    min_gap_hours: bad"));
  for (const { flags, merge } of paths(fx))
    for (const call of [flags, merge])
      defers(fx, friction("P1"), "retro.min_gap_hours needs Python", call);
});
