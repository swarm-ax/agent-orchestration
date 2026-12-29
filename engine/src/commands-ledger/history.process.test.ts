import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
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
const select = (ref: string | null, extra: Record<string, unknown> = {}): string =>
  line({
    ts: "2026-01-02T03:04:05+00:00",
    event: "select",
    repo: "o/r",
    provider: "claude",
    model: "opus",
    effort: "high",
    role: "implementer",
    ...(ref === null ? {} : { ref }),
    ...extra,
  });
const complete = (ref: string | null, extra: Record<string, unknown> = {}): string =>
  line({
    ts: "2026-01-02T04:04:05.123+05:30",
    event: "complete",
    repo: "o/r",
    role: "implementer",
    outcome: "ok",
    findings: 0,
    ...(ref === null ? {} : { ref }),
    ...extra,
  });

const RICH = [
  select("PR-1", { surface_rule: "stacked", provisional: true }),
  complete("PR-1", { reviewer: "codex:gpt", findings: 3, outcome: "rework", mismatch: true }),
  select("PR-2", { role: "reviewer", model: "gpt", provider: "codex" }),
  complete("PR-2", { role: "reviewer", handback: true, failure_class: "infra" }),
  select("orch", { role: "orchestrator", effective: "claude:opus @ XHIGH" }),
  select("orch-bad", { role: "orchestrator", effective: "no rung" }),
  select("PR-3", { surface_rule: "harness", model: "módelo-ñ 🚀" }),
  complete("PR-4", { findings: 2, outcome: "" }),
  complete("PR-5", { role: "unknown", provider: "p", model: "m", effort: "low" }),
  select(null),
  select("   \u00a0"),
  line({ event: "friction", ref: "PR-9", note: "ignored" }),
  line({ event: "usage", ref: "PR-6", role: "implementer", cost: 0.25, tokens: 12 }),
  line({ event: "gate", ref: "PR-9" }),
  complete("./dir/PR 7 ñ"),
  select("PR-1", { model: "sonnet" }),
  "\n",
  "[1, 2]\n",
].join("");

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

const many = Array.from({ length: 14 }, (_, at) => select(`item-${at}`)).join("");
const ledger = (body: string | Buffer): Setup => ({ home: { "ledger.jsonl": body } });
const BY_MODEL = ["--by", "model,effort", "--role", "implementer"];
const byRole = (role: string): string[] => ["--by", "model,effort", "--role", role];
const orchestrated = (ref: string, effective: unknown, extra = {}): string =>
  select(ref, { role: "orchestrator", effective, ...extra }) +
  complete(ref, { role: "orchestrator", unflagged: 3, findings: 1, outcome: "rework" });
const ORCHESTRATED = ledger(
  orchestrated("a", "claude:opus@XHIGH") +
    orchestrated("b", "claude:opus@unknown") +
    orchestrated("c", "openrouter/anthropic/claude-opus-5@high") +
    orchestrated("d", "openrouter/a:b@high") +
    orchestrated("e", "no rung") +
    orchestrated("f", 7, { unflagged: true }) +
    complete("f", { role: "orchestrator", unflagged: 4 }) +
    line({ event: "escalate", ref: "a", role: "orchestrator", from: "claude:opus@low" }) +
    line({ event: "escalate", ref: "a", role: "orchestrator", from: "", effective: "p:m@low" }),
);
const GROUPED: Setup = {
  home: {
    "catalog.local.yaml": "models:\n  - id: trial-model\n    aliases: [trial]\n    cost: flat\n",
    "ledger.jsonl.archive-0000000000000001": [
      select("old", { model: "trial" }),
      complete("old", { findings: 9 }),
      complete("old", { findings: 1, outcome: "rework" }),
      select("again", { model: "trial-model" }),
    ].join(""),
    "ledger.jsonl": [
      complete("again"),
      select("again", { model: "trial-model" }),
      complete("again"),
      select("fourth", { model: "trial-model" }),
      complete("fourth"),
      line({ event: "escalate", ref: "old", from: "Claude:trial@HIGH" }),
      line({ event: "escalate", ref: "old", from: "codex:other@low" }),
      select("review", { model: "unrelated", role: "reviewer" }),
      ...Array.from({ length: 10 }, (_, i) => select(`extra-${i}`, { model: `model-${i}` })),
    ].join(""),
  },
};

const rich: Setup = { home: { "ledger.jsonl": RICH, "assets.yaml": FOLLOWUPS } };

const ARCHIVE = "ledger.jsonl.archive-000000000000000";
/** The first archive ends without a newline; the attempts of PR-1 are spread over three segments. */
const ARCHIVED: Setup = {
  home: {
    [`${ARCHIVE}2`]: complete("PR-1", { outcome: "rework", findings: 1 }) + select("PR-8"),
    [`${ARCHIVE}1`]: RICH + select("PR-1", { model: "older" }).trimEnd(),
    "ledger.jsonl": select("PR-8", { model: "newer" }) + many,
    "assets.yaml": FOLLOWUPS,
  },
};

const pool = (body: string): Setup => ({
  home: { "assets.yaml": `providers:\n  - id: demo\n    ${body}\n`, "ledger.jsonl": RICH },
});

const gate = (
  ts: unknown,
  name: unknown,
  ref: unknown,
  reason: unknown,
  extra: Record<string, unknown> = {},
): string => line({ ts, event: "gate", gate: name, ref, reason, ...extra });
const hour = (at: number, rest = ":00:00+00:00"): string =>
  `2026-03-01T${String(at).padStart(2, "0")}${rest}`;

const GATES = [
  gate(hour(1), "review-round", "demo/PR-1", "redesign"),
  gate(hour(2), "review-round", "demo/PR-1", "redesign"),
  gate(hour(3, ":00:00.25+00:00"), "review-round", "demo/PR-1", "resolved-changed"),
  gate(hour(3), "review-round", "demo/#5", "dirty-range"),
  gate(hour(9), "review-round", "demo/#5", "resolved-unchanged"),
  gate(hour(4), "land-check", "other/#5", "checks-pending"),
  gate(hour(4, ":30:00+05:30"), "land-check", "demo/#5", "preflight"),
  gate(hour(5), "land-check", "demo/#5", "resolved-override"),
  gate(hour(6), "land-check", "other/#5", "resolved-unclassified"),
  gate(hour(7), "land-check", "demo/item-0123456789abcdef01234567", "held"),
  gate(hour(8), "land-check", "demo/item-0123456789abcdef01234567", "resolved-exception"),
  gate(hour(8), "land-check", "demo/#6", "held"),
  gate(hour(2), "land-check", "demo/#6", "resolved-association"),
  gate(hour(1), "puerta-ñ", "demo/#7", "held"),
  gate(hour(1), "a\nb", "démo/#7", "held"),
  gate(hour(2), "orphan", "demo/#8", "resolved-changed"),
  gate("2026-03-01+10:00:00.5Z", "separator", "demo/#9", "held"),
  gate("2026-03-01-10:00:00.5", "separator", "demo/#10", "held"),
  gate("2026-03-01+10:00:00.5", "separator", "demo/#11", "held"),
  gate("20260301-100000.5Z", "separator", "demo/#12", "held"),
  // Malformed gate rows count for nothing.
  gate(hour(1, ":00:00"), "malformed", "demo/#1", "held"),
  gate("yesterday", "malformed", "demo/#1", "held"),
  gate(20_260_301, "malformed", "demo/#1", "held"),
  gate({ at: 1 }, "malformed", "demo/#1", "held"),
  gate(hour(1), 5, "demo/#1", "held"),
  gate(hour(1), "malformed", null, "held"),
  gate(hour(1), "malformed", "demo/#1", ["held"]),
  line({ event: "gate" }),
  line({ event: "friction", gate: "malformed", ref: "demo/#1", reason: "held" }),
  "[1]\n",
].join("");

const gates: Setup = { home: { "ledger.jsonl": GATES, "assets.yaml": FOLLOWUPS } };
const GATES_ARCHIVED: Setup = {
  home: {
    [`${ARCHIVE}1`]: gate(hour(1), "g", "demo/#1", "held") + gate(hour(2), "g", "demo/#2", "held"),
    [`${ARCHIVE}2`]: gate(hour(3), "g", "demo/#1", "resolved-changed"),
    "ledger.jsonl": gate(hour(9), "g", "demo/#2", "resolved-followups-done"),
  },
};
const GATE_VIEWS: [string, string[]][] = [
  ["all", []],
  ["full and now", ["--full", "--now", "2026-04-01T00:00:00+00:00"]],
  ["since", ["--since", hour(4)]],
  ["since zulu", ["--since=2026-03-01T03:30:00Z"]],
  ["since after everything", ["--since", "2027-01-01T00:00:00+00:00"]],
  ["since with a sign as separator", ["--since", "2026-03-01+03:00:00.5Z"]],
  ["since naive", ["--since", "2026-03-01-10:00:00.5"]],
  ["since naive with a plus", ["--since", "2026-03-01+10:00:00.5"]],
  ["since a date", ["--since", "2026-03-01"]],
  ["since garbage", ["--since", "yesterday"]],
  ["repo", ["--repo", "demo"]],
  ["repo and since", ["--repo", "demo", "--since", hour(4)]],
  ["repo with a secretish name", ["--repo", `sk-${"a".repeat(12)}`]],
  ["unknown repo", ["--repo", "none"]],
  ["repo with a path", ["--repo", "owner/name"]],
  ["repo dots", ["--repo", ".."]],
  ["invalid since before repo", ["--since", "no", "--repo", "a/b"]],
  ["ref", ["--ref", "#5"]],
  ["ref and repo", ["--ref", "PR-1", "--repo", "demo"]],
  ["ref that is hashed", ["--ref", "item"]],
  ["last refusal", ["--last", "1", "--since", "no"]],
  ["role refusal", ["--role", "reviewer"]],
  ["hide amounts refusal", ["--hide-amounts"]],
  ["risk refusal first", ["--risk", "low", "--last", "1"]],
  ["quality events refusal first", ["--quality-events"]],
  ["check refusal first", ["--check"]],
  ["all refusal first", ["--all"]],
];

/** Longer than the reader's first buffer. */
const LONG_ROW = `{"note":"${"x".repeat(2 ** 20)}"}\n`;

const ALIASES = `preferences:
  ledger:
    repo_aliases: {demo-old: demo, "huerto-añejo": demo}
providers:
  - id: claude
    aliases: {claude-local: [bramble]}
  - id: codex
    aliases: [thistle]
followups:
  - ref: PR-1
`;
const aliased: Setup = { home: { "ledger.jsonl": GATES + RICH, "assets.yaml": ALIASES } };

const usage = (tier: unknown, thread: unknown = "run-1"): string =>
  line({ event: "usage", ref: "PR-1", service_tier: tier, tier_thread: thread, provider: "codex" });
const tiers = (rows: string, catalog?: string): Setup => ({
  home: {
    "ledger.jsonl": RICH + rows,
    "assets.yaml": FOLLOWUPS,
    ...(catalog === undefined ? {} : { "catalog.local.yaml": catalog }),
  },
});
const STANDARD = usage("default") + usage(" Standard ") + usage("auto") + usage(null) + usage("");

const handled: [string, string[], Setup][] = [
  ["context quality events without orchestrator role", ["--context", "--quality-events"], rich],
  [
    "active harness adds repo aliases to gates without changing storage",
    ["--gates", "--repo", "old"],
    {
      harness: "fixture",
      home: {
        "assets.yaml": `harnesses:
  fixture: {preferences: {ledger: {repo_aliases: {old: demo}, layout: split}}}
  other: {preferences: {ledger: {repo_aliases: {old: missing}}}}
`,
        "ledger.jsonl": GATES,
      },
    },
  ],
  ["empty harnesses", [], { home: { "assets.yaml": "harnesses: {}\n" } }],
  [
    "empty harnesses with repo aliases",
    ["--gates", "--repo", "old"],
    {
      home: {
        "assets.yaml": "harnesses: {}\npreferences:\n  ledger:\n    repo_aliases: {old: demo}\n",
        "ledger.jsonl": GATES,
      },
    },
  ],
  [
    "an ambiguous provider alias",
    [],
    {
      home: {
        "ledger.jsonl": RICH,
        "assets.yaml": "providers:\n  - id: a\n    aliases: [x]\n  - id: b\n    aliases: [x]\n",
      },
    },
  ],
  [
    "gates beside an ambiguous provider alias",
    ["--gates", "--repo", "demo"],
    {
      home: {
        "ledger.jsonl": GATES,
        "assets.yaml": "providers:\n  - id: a\n    aliases: [x]\n  - id: b\n    aliases: [x]\n",
      },
    },
  ],
  ["aliases", [], aliased],
  ["aliases ref", ["--ref", "PR-1"], aliased],
  ["aliases last", ["--last", "5"], aliased],
  ["gates an aliased repo", ["--gates", "--repo", "demo-old"], aliased],
  ["gates a canonical repo beside aliases", ["--gates", "--repo", "demo"], aliased],
  ["gates torn line", ["--gates"], ledger(GATES + '{"event":')],
  ["gates skipped NaN line", ["--gates"], ledger(GATES + '{"event":"select","x":NaN}\n')],
  ["select without a model", [], ledger(line({ event: "select", ref: "a", provider: "p" }))],
  ["standard tiers", [], tiers(STANDARD)],
  ["standard tiers by ref", ["--ref", "PR-1"], tiers(STANDARD)],
  ["standard tiers with a local catalog", [], tiers(STANDARD, "models:\n  - id: own\n")],
  ["a fast tier on no tracked run", [], tiers(usage("fast", null) + usage("fast", "a b"))],
  ["a long row", [], ledger(LONG_ROW)],
  ...GATE_VIEWS.map(([name, args]): [string, string[], Setup] => [
    `gates ${name}`,
    ["--gates", ...args],
    gates,
  ]),
  ["gates astral gate name", ["--gates"], ledger(gate(hour(1), "🚪", "d/#1", "held"))],
  ["gates empty ledger", ["--gates"], ledger("")],
  ["gates absent ledger", ["--gates"], { home: { "assets.yaml": FOLLOWUPS } }],
  ["gates absent everything", ["--gates"], {}],
  ["gates without gate rows", ["--gates"], rich],
  ["gates across archives", ["--gates"], GATES_ARCHIVED],
  ["gates across archives since", ["--gates", "--since", hour(2)], GATES_ARCHIVED],
  ["rich", [], rich],
  ["last", ["--last", "2"], rich],
  ["last zero", ["--last", "0"], rich],
  ["last glued", ["--last=100"], rich],
  ["role implementer", ["--role", "implementer"], rich],
  ["role reviewer", ["--role", "reviewer", "--last", "1"], rich],
  ["role orchestrator", ["--role", "orchestrator"], rich],
  ["role unknown", ["--role", "unknown"], rich],
  ["ref", ["--ref", "PR-1"], rich],
  ["ref with followup only", ["--ref", "gone"], rich],
  ["ref with followup only and last", ["--ref", "gone", "--last", "1"], rich],
  ["ref with usage only", ["--ref", "PR-6"], rich],
  ["ref with usage only and last zero", ["--ref", "PR-6", "--last", "0"], rich],
  ["ref of another role", ["--ref", "PR-1", "--role", "reviewer"], rich],
  ["unknown ref", ["--ref", "PR-404"], rich],
  ["full and now", ["--full", "--now", "2026-02-01T00:00:00-03:00"], rich],
  ["capped", [], ledger(many)],
  ["uncapped", ["--full"], ledger(many)],
  ["empty ledger", [], ledger("")],
  ["absent ledger", [], { home: { "assets.yaml": FOLLOWUPS } }],
  ["absent everything", [], {}],
  ["empty assets", [], { home: { "assets.yaml": "", "ledger.jsonl": many } }],
  [
    "path-like refs",
    [],
    ledger(["./a/.", "/x/y//", "~/", "C:\\dir\\f", "a b/c"].map((ref) => select(ref)).join("")),
  ],
  ["no final newline", [], ledger(select("a") + select("b").trimEnd())],
  [
    "anchored yaml",
    [],
    { home: { "assets.yaml": "followups: &f []\nx: *f\n", "ledger.jsonl": many } },
  ],
  ["plans beside", [], { home: { "plans/p.md": "x", "ledger.jsonl": many } }],
  ["grouping across archives with capping", BY_MODEL, GROUPED],
  ["full grouping", [...BY_MODEL, "--full"], GROUPED],
  ["empty grouping", BY_MODEL, {}],
  ["grouping reviewer attempts", byRole("reviewer"), rich],
  ["grouping orchestrator attempts by effective rung", byRole("orchestrator"), ORCHESTRATED],
  ["grouping the role a legacy log lacks", byRole("unknown"), rich],
  ["grouping names an ignored ref", [...BY_MODEL, "--ref", "PR-1"], rich],
  ["grouping names an ignored ref and last", [...BY_MODEL, "--last", "1", "--ref", "a"], rich],
  ["grouping at a pinned time", [...BY_MODEL, "--now", "2026-02-01T00:00:00+00:00"], rich],
  ["grouping without a role", ["--by", "model,effort"], rich],
  ["grouping by an unknown key", ["--by", "effort", "--role", "reviewer"], rich],
  ["grouping by an unknown key without a role", ["--by", "model"], rich],
  [
    "grouping orders tied effort lists by Unicode code point",
    BY_MODEL,
    ledger(
      select("a", { provider: "p", model: "m", effort: ["🚀"] }) +
        select("b", { provider: "p", model: "m", effort: ["！"] }),
    ),
  ],
  ["grouping with legacy incomplete model fields", BY_MODEL, rich],
  [
    "grouping with tiered implementer usage",
    BY_MODEL,
    ledger(line({ event: "usage", ref: "old", role: "implementer", service_tier: "fast" })),
  ],
  [
    "grouping with unsafe integer findings and missing fields",
    BY_MODEL,
    ledger(
      select("a", { provider: "", model: "", effort: "" }) +
        complete("a", { findings: 2 ** 53 }) +
        complete("b", { findings: 2 ** 53 }) +
        line({ event: "escalate", ref: "a", from: "Claude:NoEffort" }),
    ),
  ],
  [
    "grouping preserves vendor route, colon, and slash rungs",
    BY_MODEL,
    ledger(
      select("a", { provider: "openrouter", model: "anthropic/claude-opus-5", effort: "high" }) +
        select("b", { provider: "claude", model: "m:x", effort: "high" }) +
        line({ event: "escalate", ref: "a", from: "openrouter/foo/bar@high" }),
    ),
  ],
  [
    "grouping formats non-string rung parts and cost like Python",
    BY_MODEL,
    {
      home: {
        "assets.yaml": "providers: []\n",
        "catalog.local.yaml": "models:\n  - id: odd-cost\n    cost: [a]\n",
        "ledger.jsonl":
          select("a", { provider: ["x"], model: "m", effort: 1.5 }) +
          '{"event":"select","ref":"b","provider":"p","model":"m","effort":2.0}\n' +
          select("c", { provider: "p", model: "odd-cost", effort: "high" }),
      },
    },
  ],
  [
    "grouping escalates empty from to row rung and keeps whitespace",
    BY_MODEL,
    ledger(
      line({ event: "escalate", ref: "a", from: "", provider: "q", model: "w", effort: "low" }) +
        line({
          event: "escalate",
          ref: "a",
          from: "   ",
          provider: "q",
          model: "w",
          effort: "low",
        }),
    ),
  ],
  ["positive limits", [], pool("tpm_limit: 5\n    max_concurrent: 2 # two")],
  ["over the rotation size", [], ledger(select("a").repeat(16_000))],
  ["archives only", [], { home: { [`${ARCHIVE}1`]: RICH } }],
  ["archives out of order", ["--full"], ARCHIVED],
  ["ref across archives", ["--ref", "PR-1"], ARCHIVED],
  ["last across archives", ["--last", "1"], ARCHIVED],
  ["misnamed archive", [], { home: { "ledger.jsonl": many, "ledger.jsonl.archive-0001": RICH } }],
  [
    "a custom rotation size",
    [],
    {
      home: {
        "assets.yaml": "preferences:\n  ledger:\n    rotate_bytes: 10\n",
        "ledger.jsonl": many,
      },
    },
  ],
  // `json.loads` and `JSON.parse` both keep the last of a repeated key.
  [
    "repeated keys",
    [],
    ledger('{"event":"select","model":"m","ref":"a","x":{"ref":1},"ref":"b","model":"n"}\n'),
  ],
  ...[
    ["small scientific float", "1e-5"],
    ["tiny float", "1e-7"],
    ["decimal small float", "0.00001"],
    ["large scientific float 1e16", "1e16"],
    ["large scientific float 1e22", "1e22"],
    ["negative zero in list", "[-0.0]"],
    ["mixed quotes and astral text", JSON.stringify(["café 🚀", "a'b", "\n"])],
    ["control char in list", JSON.stringify(["\u0001"])],
    ["del char in list", JSON.stringify(["\u007f"])],
    ["non-ascii string in list", JSON.stringify(["a\u00a0b"])],
  ].map(([label, effort]): [string, string[], Setup] => [
    `grouping with ${label}`,
    BY_MODEL,
    ledger(`{"event":"select","ref":"a","provider":"p","model":"m","effort":${effort}}\n`),
  ]),
  [
    "null followup kind",
    [],
    {
      home: { "assets.yaml": "followups:\n  - ref: PR-1\n    kind: null\n", "ledger.jsonl": RICH },
    },
  ],
  [
    "mapping followups",
    [],
    { home: { "assets.yaml": "followups: {ref: PR-1}\n", "ledger.jsonl": RICH } },
  ],
  ["numeric followup", [], { home: { "assets.yaml": "followups:\n  - ref: 12\n" } }],
];

const deferred: [string, string[], Setup][] = [
  [
    "an alias that is not a provider ID",
    [],
    { home: { "assets.yaml": "providers:\n  - id: a\n    aliases: ['b c']\n" } },
  ],
  ["a fast tier", [], tiers(usage("fast"))],
  ["a priority tier", ["--ref", "PR-1"], tiers(usage("priority"))],
  [
    "local quirks that change the standard tiers",
    [],
    tiers(STANDARD, "quirks:\n  codex: {standard_service_tiers: [flex]}\n"),
  ],
  ["tiers with a broken local catalog", [], tiers(STANDARD, "index_versions: 1\n")],
  [
    "grouping with local quirks that change the standard tiers",
    BY_MODEL,
    tiers(STANDARD, "quirks:\n  codex: {standard_service_tiers: [flex]}\n"),
  ],
  [
    "grouping with tiers and a broken local catalog",
    BY_MODEL,
    tiers(STANDARD, "index_versions: 1\n"),
  ],
  [
    "grouping with integer-valued float cost",
    BY_MODEL,
    {
      home: {
        "assets.yaml": "providers: []\n",
        "catalog.local.yaml": "models:\n  - id: float-cost\n    cost: 2.0\n",
        "ledger.jsonl": select("c", { provider: "p", model: "float-cost", effort: "high" }),
      },
    },
  ],
  [
    "grouping with integer-valued number in cost list",
    BY_MODEL,
    {
      home: {
        "assets.yaml": "providers: []\n",
        "catalog.local.yaml": "models:\n  - id: list-cost\n    cost: [2.0]\n",
        "ledger.jsonl": select("c", { provider: "p", model: "list-cost", effort: "high" }),
      },
    },
  ],
  ...[["unsafe integer", "99999999999999999999"]].map(
    ([label, effort]): [string, string[], Setup] => [
      `grouping with ${label}`,
      BY_MODEL,
      ledger(`{"event":"select","ref":"a","provider":"p","model":"m","effort":${effort}}\n`),
    ],
  ),
  [
    "grouping with non-ascii escalate from",
    BY_MODEL,
    ledger(line({ event: "escalate", ref: "a", from: "p:Vend/módelo@high" })),
  ],
  [
    "grouping with slash alias of non-ascii model id",
    BY_MODEL,
    {
      home: {
        "assets.yaml": "providers: []\n",
        "catalog.local.yaml": "models:\n  - id: módelo-ñ\n    aliases: [v/trial]\n",
        "ledger.jsonl": line({ event: "escalate", ref: "a", from: "p:v/trial@high" }),
      },
    },
  ],
  [
    "a repo alias cycle",
    [],
    { home: { "assets.yaml": "preferences:\n  ledger:\n    repo_aliases: {a: b, b: a}\n" } },
  ],
  [
    "aliases beside an unmodelled section",
    [],
    { home: { "assets.yaml": "other: 1\nproviders:\n  - id: a\n    aliases: [b]\n" } },
  ],
  ["gates torn gate line", ["--gates"], ledger(GATES + '{"event":"gate",')],
  ["gates json", ["--gates", "--json"], gates],
  ["gates with models", ["--gates", "--models"], {}],
  ["gates with usage", ["--gates", "--usage"], gates],
  ["gates non-ASCII repo", ["--gates", "--repo", "démo"], gates],
  ["gates non-ASCII ref", ["--gates", "--ref", "ñ"], gates],
  ["gates week date since", ["--gates", "--since", "2026-W10-1T00:00:00+00:00"], gates],
  ["gates fractional offset since", ["--gates", "--since", `${hour(1)}:00.5`], gates],
  ["gates far since", ["--gates", "--since", "9999-01-01T00:00:00+00:00"], gates],
  ["gates fractional offset row", ["--gates"], ledger(gate(`${hour(1)}:00.5`, "g", "d/#1", "h"))],
  ["gates far row", ["--gates"], ledger(gate("9999-01-01T00:00:00Z", "g", "d/#1", "h"))],
  ["gates lone surrogate", ["--gates"], ledger(gate(hour(1), "\ud800", "d/#1", "held"))],
  [
    "gates linked ledger",
    ["--gates"],
    { home: { real: GATES }, links: { "ledger.jsonl": "real" } },
  ],
  ["context", ["--context", "--role", "orchestrator"], rich],
  ["usage", ["--usage"], rich],
  ["json", ["--json"], rich],
  ["split usage", [], { home: { "ledger.jsonl": many, "ledger.jsonl.usage.jsonl": "" } }],
  ["ordered", [], { home: { "ledger.jsonl": many, "ledger.jsonl.order": "" } }],
  ["rollup", [], { home: { "ledger.jsonl.rollup.json": "{}" } }],
  ["archive with a torn line", [], { home: { [`${ARCHIVE}1`]: '{"event":' } }],
  ["archive that is a link", [], { home: { real: many }, links: { [`${ARCHIVE}1`]: "real" } }],
  ["linked ledger", [], { home: { real: many }, links: { "ledger.jsonl": "real" } }],
  ["carriage return", [], ledger(select("a") + "\r" + select("b"))],
  ["byte order mark", [], ledger("\ufeff" + select("a"))],
  ["invalid UTF-8", [], ledger(Buffer.from([0x7b, 0xff, 0x7d, 0x0a]))],
  ["torn line", [], ledger(select("a") + '{"event":')],
  ["NaN", [], ledger('{"event":"select","model":"m","ref":"a","x":NaN}\n')],
  ["Infinity", [], ledger('{"event":"select","model":"m","ref":"a","x":-Infinity}\n')],
  ["unsafe findings", [], ledger(complete("a", { findings: 2 ** 53 }))],
  ["float flag", [], ledger('{"event":"select","model":"m","ref":"a","provisional":0.0}\n')],
  // Python warns about each of these before the listing or the refusal.
  ["zero tpm_limit", [], pool("tpm_limit: 0")],
  ["zero tpm_limit with quality events", ["--quality-events"], pool("tpm_limit: 0")],
  ["float tpm_limit", [], pool("tpm_limit: 5.0")],
  ["anchored float tpm_limit", [], pool("note: &n 5.0\n    tpm_limit: *n")],
  ["text tpm_limit", [], pool('tpm_limit: "5"')],
  ["float max_concurrent", [], pool("max_concurrent: &n 2.0")],
  ["zero max_concurrent", [], pool("max_concurrent: 0")],
  ["float findings", [], ledger('{"event":"complete","ref":"a","findings":2.0,"outcome":"ok"}\n')],
  ["text findings", [], ledger(complete("a", { findings: "3" }))],
  ["lone surrogate", [], ledger('{"event":"select","model":"\\ud800","ref":"a"}\n')],
  ["non-string model", [], ledger(select("a", { model: 5 }))],
  ["split layout", [], { home: { "assets.yaml": "preferences:\n  ledger:\n    layout: split\n" } }],
  ["bad policy", [], { home: { "assets.yaml": "providers:\n  - id: a\n    policy: sometimes\n" } }],
  ["bad efforts", [], { home: { "assets.yaml": "providers:\n  - id: a\n    efforts: []\n" } }],
  ["float followup", [], { home: { "assets.yaml": "followups:\n  - ref: 42.0\n" } }],
  ["linked assets to nowhere", [], { links: { "assets.yaml": "missing" } }],
  ["assets path climbs", [], { home: { "d/x": "" }, assetsAt: "d/../assets.yaml" }],
  ["assets path ends in a slash", [], { assetsAt: "assets.yaml/" }],
  ["year zero", ["--now", "0000-01-01T00:00:00+00:00"], rich],
  ["week date", ["--now", "2026-W10-1T00:00:00+00:00"], rich],
  ["fractional offset", ["--now", "2026-01-01T00:00:00+00:00:00.5"], rich],
  ["midnight 24", ["--now", "2026-01-01T24:00:00+00:00"], rich],
  ["naive now", ["--now", "2026-01-01T00:00:00"], rich],
  ["huge last", ["--last", "2147483648"], rich],
];

await testHistory(handled, deferred);

await test("history reads no data without the caller's environment", () => {
  inBox(rich, (_home, work, assetsPath) => {
    const actual = runLedgerCommand("history", [], { cwd: work, assetsPath });
    assert.equal(actual.status, "defer", JSON.stringify(actual));
  });
});

// Python answers `history` with a hold when it cannot read the checkout's policy.
await test("history defers: unreadable repository policy", () => {
  inBox(rich, (home, work, assetsPath) => {
    mkdirSync(join(work, "AGENTS.md"));
    const env = environment(home, assetsPath);
    const python = spawnSync("python3", ["-I", orch, "history"], { cwd: work, env });
    assert.equal(python.status, 1);
    const actual = runLedgerCommand("history", [], { cwd: work, assetsPath, env });
    assert.equal(actual.status, "defer", JSON.stringify(actual));
  });
});

await test("history defers: a ledger that is a FIFO", () => {
  inBox({}, (home, work, assetsPath) => {
    execFileSync("mkfifo", [join(home, "ledger.jsonl")]);
    const env = environment(home, assetsPath);
    for (const args of [[], ["--gates"]]) {
      const actual = runLedgerCommand("history", args, { cwd: work, assetsPath, env });
      assert.equal(actual.status, "defer", JSON.stringify(actual));
    }
  });
});

await test("history defers: gates under a moved Git directory or an unreadable policy", () => {
  inBox(gates, (home, work, assetsPath) => {
    const env = environment(home, assetsPath);
    const moved = { ...env, GIT_COMMON_DIR: join(home, "moved") };
    const gitEnv = runLedgerCommand("history", ["--gates"], { cwd: work, assetsPath, env: moved });
    assert.equal(gitEnv.status, "defer", JSON.stringify(gitEnv));
    mkdirSync(join(work, "AGENTS.md"));
    const policy = runLedgerCommand("history", ["--gates"], { cwd: work, assetsPath, env });
    assert.equal(policy.status, "defer", JSON.stringify(policy));
  });
});

// Python's Git keeps the variables the engine's Git drops, so it can name another directory and
// read a policy the engine never looks at.
const hidden: [string, (path: string) => void, (missing: string) => string][] = [
  ["unreadable AGENTS.md", (path) => writeFileSync(path, "", { mode: 0 }), (missing) => missing],
  ["AGENTS.md directory", (path) => mkdirSync(path), (missing) => missing],
  ["empty value", (path) => writeFileSync(path, "", { mode: 0 }), () => ""],
];

for (const [name, policy, value] of hidden) {
  await test(`history defers: GIT_COMMON_DIR with a policy below the root, ${name}`, () => {
    inBox(rich, (home, work, assetsPath) => {
      const env = environment(home, assetsPath);
      execFileSync("git", ["init", "-q"], { cwd: work, env });
      const cwd = join(work, "sub");
      mkdirSync(cwd);
      policy(join(cwd, "AGENTS.md"));
      const moved = { ...env, GIT_COMMON_DIR: value(join(home, "moved-common-dir")) };
      const python = spawnSync("python3", ["-I", orch, "history"], { cwd, env: moved });
      assert.equal(python.status, 1);
      const actual = runLedgerCommand("history", [], { cwd, assetsPath, env: moved });
      assert.equal(actual.status, "defer", JSON.stringify(actual));
    });
  });
}

await test("history ignores identity-correction rows as non-attempts", () => {
  const correction = line({
    event: "identity-correction",
    repo: "o/r",
    row_digest: "a".repeat(64),
    ts: "2026-01-02T05:00:00+00:00",
  });
  inBox(ledger(select("PR-1") + complete("PR-1") + correction), (home, work, assetsPath) => {
    const env = environment(home, assetsPath);
    const actual = runLedgerCommand("history", [], { cwd: work, assetsPath, env });
    assert.equal(actual.status, "handled", JSON.stringify(actual));
    assert.equal(actual.exitCode, 0);
    assert.ok(actual.stdout.includes("PR-1"), actual.stdout);
    assert.ok(actual.stdout.endsWith("ok: 1 ref(s); 0 pending follow-up(s)\n"), actual.stdout);
  });
});
