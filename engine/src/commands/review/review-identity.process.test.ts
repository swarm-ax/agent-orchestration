// Differential test against the Python oracle for the reviewer identity a review round records (A1a,
// Part of #617): `_review_identity` through the real review_round_cmd, with its catalog, model
// resolution, provider pools and report rules real, and the rest of the round stubbed as the round
// harness stubs it. The catalogs are the bundled one, a temp one with the shapes the bundled one
// lacks (an alias across families, a coordinator, an empty family, ambiguous aliases, a provider
// namespace, ids one rank apart, a known key behind a dashed prefix), one with shapes Python reads
// loosely, and the bundled one under a local overlay.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import fc from "fast-check";

import type { Row } from "./entry.ts";
import { Defer } from "./report-text.ts";
import { body, round, temp, type State } from "./round-harness.process.test.ts";
import { A, B, compare, python, sample, type Op } from "./turn-harness.process.test.ts";

const URL = "https://github.com/o/r/pull/7";
const EDGE = join(temp, "identity-edge.yaml");
writeFileSync(
  EDGE,
  [
    "models:",
    "  - {id: alpha-one, family: Alpha, provider: acme, aliases: [shared-name, Alpha One]}",
    "  - {id: shared_name, family: beta}",
    "  - {id: beta-two, family: beta, name: Beta Two}",
    "  - {id: beta-two-mini, family: beta}",
    '  - {id: nofam-1, family: "  "}',
    "  - {id: coord-1, family: alpha, coordinator: true}",
    "  - {id: dup-a, family: alpha, aliases: [dup]}",
    "  - {id: dup-b, family: beta, aliases: [dup]}",
    "  - {id: gamma.three_x, family: gamma, aliases: [g3-latest]}",
    "  - {id: routed-1, family: gamma, name: acme/routed-1:2}",
    "  - {id: acme-two, family: delta, provider: acme}",
    '  - {id: other-two, family: epsilon, aliases: ["acme:acme-two"]}',
    "  - {id: combo-1, family: gamma, name: Alpha and Beta}",
    "  - {id: g3, family: delta}",
    '  - {id: "relay:delta-four", family: delta}',
    "  - {id: delta-four, family: epsilon}",
    "  - {id: twin-rank, family: zeta}",
    "  - {id: twin.rank, family: eta}",
    "  - {id: kappa, family: kfam}",
    '  - {id: "relay-x:kappa", family: rfam}',
    "",
  ].join("\n"),
);
// Shapes Python reads without failing where a stricter reader would: aliases that are not a list,
// a model without an id, a mapping of providers.
const ODD = join(temp, "identity-odd.yaml");
writeFileSync(
  ODD,
  [
    "models:",
    "  - {id: odd-one, family: delta, aliases: oops}",
    '  - {id: odd-two, family: epsilon, aliases: ["7", odd-2]}',
    "  - {family: delta, aliases: [nameless]}",
    "  - {id: odd-three, family: epsilon}",
    "",
  ].join("\n"),
);
// Python keys a number apart from its text, which the engine cannot: the round is Python's.
const NUMBER = join(temp, "identity-number.yaml");
writeFileSync(NUMBER, "models:\n  - {id: odd-two, family: epsilon, aliases: [7, odd-2]}\n");
const NULL = join(temp, "identity-null.yaml");
writeFileSync(NULL, "models:\n");
// The bundled catalog under a `catalog.local.yaml` next to the assets path.
const LOCAL = join(temp, "identity-local");
mkdirSync(LOCAL);
writeFileSync(
  join(LOCAL, "catalog.local.yaml"),
  [
    "models:",
    "  - {id: claude-opus-5-5-mini, family: anthropic}",
    "  - {id: local-distinct, family: anthropic, review_distinct: true}",
    "  - {id: local/routed, family: anthropic, review_distinct: true}",
    "  - {id: claude-sonnet-5-5, family: anthropic, aliases: [sonnet-local]}",
    "  - {id: claude-sonnet-5-5-x, family: anthropic, review_distinct: true}",
    "",
  ].join("\n"),
);

const pick = <T>(...values: T[]) => fc.constantFrom(...values);
const rare = <T>(common: T, ...others: T[]) =>
  fc.oneof(
    { weight: 12, arbitrary: fc.constant(common) },
    { weight: 2, arbitrary: pick(...others) },
  );
const flag = (name: string, values: readonly string[]) => values.map((value) => [name, value]);
const HEADS = [[], ...flag("--head", [B.toUpperCase(), "f".repeat(64), "abc", "g".repeat(40)])];
const REVIEWERS = flag("--reviewer", [
  "openai/gpt-6-3-astra @ HIGH",
  " openai : gpt-6.3-astra @xhigh ",
  "openai:gpt-6-3-astra",
  "openai:gpt-6-3-astra@turbo",
  "open ai:gpt-6-3-astra@high",
  "o;x:gpt-6-3-astra@high",
  "openai:@high",
  ":gpt-6-3-astra@high",
  "google:Gemini Neon@low",
  "google:gemini-4-neon@none",
  "openai:GPT-6-3-ASTRA@max",
  "codex:openai:gpt-6-2-sol@high",
  "anthropic:claude-sonnet-5-5@high",
  "anthropic:Claude-Opus-5.5@high",
  "anthropic:opus@high",
  "openai:astra@high",
  "x:nope-model@high",
  "anthropic:sonnet@medium",
  "x:shared_name@high",
  "x:coord-1@high",
  "x:dup@high",
  "x:beta-two@low",
  "x:beta two@low",
  "x:Gamma.Three-X@high",
  "x:acme:alpha.one@high",
  "x:odd-one@high",
  "x:odd-2@high",
  "x:local-distinct@high",
  "x:claude-opus-5-5-mini@high",
  "x:local/routed@high",
  "x:sonnet-local@high",
]);
const IMPLEMENTERS = flag("--implementer", [
  "claude-opus-5-5@high",
  "Claude-Opus-5.5",
  "anthropic:claude-opus-5-5",
  "anthropic/claude-opus-5-5@low",
  "codex-pro:gpt-6-2-sol@high",
  "codex-pro:gpt-6-2-sol",
  "claude-max/claude-sonnet-5-5",
  "opus",
  "claude",
  "",
  "gpt-6.3-astra",
  "gemini neon@high",
  "x:y:z",
  "gemini-4-neon @ medium",
  "alpha-one",
  "acme:alpha.one",
  "nofam-1",
  "beta-two",
  "Beta Two",
  "dup",
  "alpha",
  "odd-three",
  "routed-1",
  "6-3",
  "codex+pro:gpt-6-2-sol@high",
]);
const REPORTS = flag("--report", [
  "not a url",
  "https://user@host/x",
  "https://h/x?y=1",
  "https://h/x#a?b",
  "HTTPS://h/x",
  "git+ssh://h/x",
  "https://h?x",
  "https://h/x@y",
]);
const CATALOGS = [
  ["--catalog", EDGE],
  ["--catalog", ODD],
  ["--catalog", NULL],
];
const argvArb = fc.record({
  head: rare(["--head", B], ...HEADS),
  reviewer: rare(["--reviewer", "openai:gpt-6-3-astra@high"], [], ...REVIEWERS),
  implementer: rare(["--implementer", "claude-opus-5-5"], [], ...IMPLEMENTERS),
  report: rare([], ["--report", URL], ...REPORTS),
  catalog: fc.oneof(
    { weight: 6, arbitrary: fc.constant([]) },
    { weight: 4, arbitrary: fc.constant(["--catalog", EDGE]) },
    { weight: 2, arbitrary: fc.constant(["--assets", join(LOCAL, "assets.yaml")]) },
    { weight: 1, arbitrary: pick(...CATALOGS) },
  ),
  range: rare([], ["--base", A, "--head", B], ["--base", A]),
});
const PROVIDERS = [
  "",
  "providers:\n  - id: Codex-Pro\n  - id: ' claude-max '\n  - id: ''\n  - name: x\n  - plain\n",
  "providers: codex-pro\n",
  "providers:\n  codex-pro: {}\n",
];

const STATE: State = {
  warning: null,
  compat: null,
  assets: "",
  assets_error: false,
  target: null,
  repo: "o-r",
  checkout_repo: "o-r",
  admission: null,
  project_error: null,
  options: Object.fromEntries(
    ["checkout", "target", "none"].map((name) => [
      name,
      { max_self_passes: 2, max_rounds: 3, on_cap: "stop", post_cap_fix_review: "never" },
    ]),
  ),
  checkout_ref: null,
  rc: 0,
  turn: {
    n: 1,
    raise: null,
    message: "",
    mutate: {},
    extra: {},
    ci: [[], [], []],
    snapshot: null,
    total: 0,
    rung: null,
    written: true,
    fix_round: false,
    retries: [],
  },
};
const ROUND = ["review-round", "--ref", "PR-1", "--run-id", "r1", "--result", "clean"];
const CROSS = ["--reviewer", "openai:gpt-6-3-astra@high", "--implementer", "claude-opus-5-5"];
// Spellings the samples reach rarely, each with the assets it reads.
const EDGES: readonly (readonly [readonly string[], string])[] = [
  [[...CROSS, "--head", B, "--report", URL], ""],
  [[...CROSS, "--base", A, "--head", B], ""],
  [["--head", B], ""],
  [["--report", URL], ""],
  [["--reviewer", "p:m@high"], ""],
  [["--reviewer", "google:Gemini Neon@low", "--implementer", "claude-opus-5-5", "--head", B], ""],
  [["--reviewer", "openai:gpt-6-3-astra@high", "--head", B], ""],
  [
    ["--reviewer", "x:beta-two@high", "--implementer", "alpha-one", "--head", B, "--catalog", EDGE],
    "",
  ],
  [
    [
      "--reviewer",
      "x:shared_name@high",
      "--implementer",
      "alpha-one",
      "--head",
      B,
      "--catalog",
      EDGE,
    ],
    "",
  ],
  [
    [
      "--reviewer",
      "x:beta-two-mini@high",
      "--implementer",
      "beta-two",
      "--head",
      B,
      "--catalog",
      EDGE,
    ],
    "",
  ],
  [
    [...CROSS.slice(0, 2), "--implementer", "codex-pro:gpt-6-2-sol", "--head", B],
    PROVIDERS[1] ?? "",
  ],
  [
    [...CROSS.slice(0, 2), "--implementer", "claude-max/claude-sonnet-5-5", "--head", B],
    PROVIDERS[1] ?? "",
  ],
  [[...CROSS, "--head", B, "--rebase-from", A], ""],
  [
    ["--reviewer", "x:beta-two@high", "--implementer", "nofam-1", "--head", B, "--catalog", EDGE],
    "",
  ],
  [
    ["--reviewer", "x:coord-1@high", "--implementer", "beta-two", "--head", B, "--catalog", EDGE],
    "",
  ],
  [[...CROSS.slice(0, 2), "--implementer", "opus-5-5", "--head", B], ""],
  [
    ["--reviewer", "anthropic:sonnet-5-5@medium", "--implementer", "claude-opus-5-5", "--head", B],
    "",
  ],
  [["--reviewer", "x:nope-model@high", "--implementer", "claude-opus-5-5", "--head", B], ""],
  [
    [
      "--reviewer",
      "anthropic:claude-sonnet-5-5@high",
      "--implementer",
      "claude-opus-5-5",
      "--head",
      B,
    ],
    "",
  ],
  [["--reviewer", "openai:gpt-6-3-astra", "--implementer", "claude-opus-5-5", "--head", B], ""],
  [[...CROSS, "--head", "é"], ""],
  [[...CROSS, "--head", B, "--report", "https://h/é"], ""],
  [[...CROSS, "--head", B, "--report", "https://h/\u0085"], ""],
  [[...CROSS.slice(0, 3), "\u00a0claude-opus-5-5@high\u00a0", "--head", B], ""],
  [[...CROSS, "--head", "abc"], ""],
  [[...CROSS, "--head", B, "--report", "not a url"], ""],
  [[...CROSS, "--head", B, "--report", "https://user@host/x"], ""],
  [[...CROSS.slice(0, 2), "--implementer", "nothing-here", "--head", B, "--catalog", ODD], ""],
  [[...CROSS, "--head", B, "--catalog", NULL], ""],
  ...[
    ["x:other-two@high", "acme-two"],
    ["x:combo-1@high", "alpha-one"],
    ["x:gamma.three_x@high", "g3"],
    ["x:relay:delta-four@high", "delta-four"],
  ].map(
    ([reviewer = "", implementer = ""]) =>
      [
        ["--reviewer", reviewer, "--implementer", implementer, "--head", B, "--catalog", EDGE],
        "",
      ] as const,
  ),
  ...[
    ["x:claude-sonnet-5-5-x@high", "claude-sonnet-5-5"],
    ["x:local/routed@high", "claude-opus-5-5"],
  ].map(
    ([reviewer = "", implementer = ""]) =>
      [
        [
          "--reviewer",
          reviewer,
          "--implementer",
          implementer,
          "--head",
          B,
          "--assets",
          join(LOCAL, "assets.yaml"),
        ],
        "",
      ] as const,
  ),
  ...["6-3", "codex+pro:gpt-6-2-sol@high", "codex-pro:gpt-6-2-sol"].map(
    (implementer) =>
      [[...CROSS.slice(0, 2), "--implementer", implementer, "--head", B], ""] as const,
  ),
  [["--reviewer", "anthropic:opus@high", "--implementer", "claude-opus-5-5", "--head", B], ""],
  [[...CROSS, "--base", A, "--head", B, "--rebase-from", A], ""],
  [[...CROSS.slice(0, 2), "--implementer", "claude-opus-5-5@beta", "--head", B], ""],
  [
    [
      "--reviewer",
      "anthropic:claude_opus_5_5@high",
      "--implementer",
      "claude-opus-5-5",
      "--head",
      B,
    ],
    "",
  ],
  ...[
    ["x:dup@high", "beta-two"],
    ["x:twin-rank@high", "beta-two"],
    ["x:kappa@high", "relay-x:kappa"],
  ].map(
    ([reviewer = "", implementer = ""]) =>
      [
        ["--reviewer", reviewer, "--implementer", implementer, "--head", B, "--catalog", EDGE],
        "",
      ] as const,
  ),
];

const flatten = (parts: Readonly<Record<string, readonly string[]>>): string[] => [
  ...ROUND,
  ...Object.values(parts).flat(),
];

/** The namespaces Python's argparse builds; every argv here parses. */
function parsed(argvs: readonly (readonly string[])[]): Row[] {
  const answers = python(
    body,
    argvs.map((argv): Op => ["parse", argv]),
  );
  return answers.map((answer, at) => {
    const ns = (answer as unknown[])[1] as Row | null;
    assert.ok(ns !== null, JSON.stringify(argvs[at]));
    return ns;
  });
}

void test("the reviewer identity a review round records matches the Python oracle (A1a)", () => {
  const rounds = [
    ...EDGES.map(([argv, assets]) => [[...ROUND, ...argv], assets] as const),
    ...sample(fc.tuple(argvArb, fc.constantFrom(...PROVIDERS)), 420, 617_11).map(
      ([argv, assets]) => [flatten(argv), assets] as const,
    ),
  ];
  const namespaces = parsed(rounds.map(([argv]) => argv));
  const ops = namespaces.map((ns, at): Op => [
    "round",
    ns,
    { ...STATE, assets: rounds[at]?.[1] ?? "" },
    temp,
  ]);
  // Every edge answers: a deferred one would hide in the samples' deferred share.
  for (const [at, [argv]] of EDGES.entries()) {
    let deferred = false;
    try {
      round(ops[at]?.[1], ops[at]?.[2], temp);
    } catch (error) {
      deferred = error instanceof Defer;
    }
    assert.equal(deferred, false, JSON.stringify(argv));
  }
  compare(ops, { round }, body, [
    `"head":"${B}","provider":"openai","model":"gpt-6-3-astra","effort":"high",` +
      '"implementer":"claude-opus-5-5","family":"openai","author_family":"anthropic",' +
      `"relation":"cross-family","report":"${URL}"`,
    '"relation":"same-family"',
    '"implementer":"gpt-6-2-sol","family":"openai","author_family":"openai"',
    '"model":"gemini-4-neon","effort":"low"',
    '["assets","/assets.yaml"]',
    "action: --head missing: pass --head with the full reviewed commit SHA and rerun review-round",
    "action: --head 'abc': pass --head with the full reviewed commit SHA",
    "action: --reviewer missing: pass --reviewer P:M@E from the dispatch receipt",
    "action: --reviewer 'openai:gpt-6-3-astra': pass --reviewer P:M@E",
    "action: --implementer missing: model required; copy the catalog model ID from the dispatch receipt into --implementer and rerun review-round",
    "action: --implementer 'opus-5-5': unresolved model; replace with --implementer claude-opus-5-5 and rerun review-round",
    "action: --implementer 'claude-opus-5-5@beta': unresolved model; replace with --implementer claude-opus-5-5 and",
    "action: --reviewer 'x:dup@high': model required",
    '"model":"twin-rank","effort":"high"',
    "unresolved model; replace with --reviewer anthropic:claude-sonnet-5-5@medium",
    "action: --reviewer 'x:nope-model@high': model required",
    "action: set a non-empty family for nofam-1 in the catalog and rerun review-round",
    "action: --reviewer 'x:shared_name@high' aliases the implementer model; run orch.py select --role reviewer --implementer alpha-one --risk high --complexity standard --repo-dir /default --repo o-r --ref PR-1 --catalog ",
    ' --available \\"$REVIEW_OFFERS\\" with current offers, then record the new review with <fix#',
    "action: run select --role reviewer with a different model and rerun review-round",
    "action: --reviewer 'x:other-two@high' aliases the implementer model",
    "action: --implementer '6-3': model required",
    "action: --implementer 'codex+pro:gpt-6-2-sol@high': model required",
    "action: --implementer 'codex-pro:gpt-6-2-sol': model required",
    "action: pass the reviewer's report link with --report URL",
    "action: remove credentials or query string from --report URL",
    '["crash","TypeError"]',
    '["crash","KeyError"]',
  ]);
});

// Where Python's answer depends on what the port does not read, the round defers before the write
// and prints nothing: Python's Unicode tables decide text outside ASCII.
const DEFERS: readonly (readonly string[])[] = [
  [...CROSS.slice(0, 3), "claude-opus-5-5\u00e9", "--head", B],
  [
    "--reviewer",
    "openai:gpt-6-3-astra\u00e9@high",
    "--implementer",
    "claude-opus-5-5",
    "--head",
    B,
  ],
  ["--reviewer", "x:odd-2@high", ...CROSS.slice(2, 4), "--head", B, "--catalog", NUMBER],
];

void test("an identity Python reads with what the port does not defers before the write (A1a)", () => {
  const namespaces = parsed(DEFERS.map((argv) => [...ROUND, ...argv]));
  for (const [at, ns] of namespaces.entries())
    assert.throws(() => round(ns, STATE, temp), Defer, JSON.stringify(DEFERS[at]));
});
