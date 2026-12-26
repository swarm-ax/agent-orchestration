// `log` on a configured host: a present assets file, a derived repository name, the friction
// defaults and `--event revert`, each against the real orch.py. A `d` case defers.
import { chmodSync, mkdirSync, readFileSync, symlinkSync } from "node:fs";
import { join } from "node:path";

import {
  args,
  ASSETS,
  c,
  checkCli,
  checkout,
  d,
  fin,
  git,
  root,
  runCases,
  rx,
  sel,
  type Box,
  type Case,
} from "./harness.process.test.ts";

const EXAMPLE = readFileSync(
  join(root, "skills/agent-orchestration/assets/assets.example.yaml"),
  "utf8",
);
const assets = (text: string): Partial<Case> => ({ home: { "assets.yaml": text } });
const POOLS = `providers:
  - id: openai
    max_concurrent: 2
  - id: Claude
`;
const origin = (url: string) => (box: Box) => {
  checkout(box);
  git(box, "remote", "add", "origin", url);
};
const WHEN = ["--now", "2026-01-01T00:00:00+00:00"];
const note = (...extra: string[]): string[] => [
  "log",
  "--event",
  "friction",
  "--ref",
  "item-1",
  "--note",
  "the tool was slow",
  ...WHEN,
  ...extra,
];
const revert = (...extra: string[]): string[] => [
  "log",
  "--event",
  "revert",
  "--ref",
  "item-1",
  "--repo",
  "r",
  ...WHEN,
  ...extra,
];
const derived = (name: string, url: string, has = rx`"repo":"widget"`): Case =>
  c(name, [sel({ repo: null })], { setup: origin(url), has });
const underivable = (name: string, url: string): Case =>
  d(name, [sel({ repo: null })], { setup: origin(url) });

const UNICODE_CAP = "providers:\n  - id: openai\n    max_concurrent: \u0662\n";

for (const [bits, lock] of [
  [0o300, true],
  [0o100, false],
  [0o100, true],
  [0o000, false],
] as const) {
  const name = `log with ledger directory mode ${bits.toString(8)}${lock ? " and a lock" : ""}`;
  await checkCli(
    d(name, [sel()], {
      assetsAt: "config/assets.yaml",
      home: {
        "config/assets.yaml": POOLS,
        "config/ledger.jsonl": "",
        ...(lock ? { "config/ledger.jsonl.write.lock.sqlite": "" } : {}),
      },
    }),
    { mode: { dir: "config", bits } },
  );
}
/** A ledger that has rotated: an absent active file beside its older segments; a rollup defers. */
const rotated = (name: string, run: string[], setup?: (box: Box) => void): Case[] =>
  ["archive-0000000000000001", "rollup", "rollup-0000000000000001"].map((segment) =>
    (segment.startsWith("archive") ? c : d)(`${name} next to ${segment}`, [run], {
      home: { [`ledger.jsonl.${segment}`]: "{}\n", ...(setup && { "assets.yaml": POOLS }) },
      ...(setup && { setup }),
    }),
  );

const cap = (value: string): Partial<Case> =>
  assets(`providers:\n  - id: openai\n    max_concurrent: ${value}\n`);
/** A reviewer row has no `checkout_head`, so these two keys touch unless a stamp sits between. */
const UNSTAMPED = rx`"role":"reviewer","service_tier"`;
const uncapped = (value: string): Case =>
  c(`a cap of ${value} stamps nothing`, [sel()], { ...cap(value), has: UNSTAMPED });

/** `logical-link -> real/sub`: the system opens `logical-link/../assets.yaml` inside `real/`. */
const linked = (real: string): Partial<Case> => ({
  home: { "assets.yaml": "{}\n", "real/assets.yaml": real },
  setup: (box) => {
    mkdirSync(join(box.home, "real/sub"), { recursive: true });
    symlinkSync("real/sub", join(box.home, "logical-link"));
  },
  env: (box) => ({ [ASSETS]: `${box.home}/logical-link/../assets.yaml` }),
});

const ROTATE = "preferences:\n  ledger:\n    rotate_bytes: ";
const rotateAt = (size: string): Partial<Case> => assets(`${ROTATE}${size}\n`);
const ITEM = { ref: "item-1" };
const ALIASED = assets("preferences:\n  ledger:\n    repo_aliases:\n      r: s\n");
const aliasedTo = (name: string): Partial<Case> =>
  assets(`preferences:\n  ledger:\n    repo_aliases:\n      r: ${name}\n`);
/** A select stored under the name an alias replaced. */
const stored = (repo: string): Partial<Case> => ({
  home: {
    ...ALIASED.home,
    "ledger.jsonl": `{"ts":"2025-01-01T00:00:00+00:00","event":"select","repo":"${repo}","ref":"item-1","role":"reviewer","provider":"openai","model":"gpt-x","effort":"low","complexity":"standard","risk":"high"}\n`,
  },
});

const cases: Case[] = [
  c("a cap at Python's limit stamps the instance", [sel()], {
    ...cap("2147483647"),
    has: rx`"provider_instance":"openai"`,
  }),
  uncapped("2147483648"),
  uncapped("\u0662\u0661\u0664\u0667\u0664\u0668\u0663\u0666\u0664\u0668"),
  uncapped("9007199254740993"),

  d(
    "a split layout behind a link and ..",
    [sel()],
    linked("preferences:\n  ledger:\n    layout: split\n"),
  ),
  c("the assets file behind a link and .. is the one the system opens", [sel()], {
    ...linked("providers:\n  - id: openai\n    max_concurrent: 1\n"),
    has: rx`"provider_instance":"openai"`,
  }),
  d("an assets file named with a trailing slash", [sel()], {
    ...assets("{}\n"),
    env: (box) => ({ [ASSETS]: `${box.assets}/` }),
  }),
  c("a cap in Unicode digits stamps its instance", [sel()], {
    ...assets(UNICODE_CAP),
    has: rx`"provider_instance":"openai"`,
  }),
  d(
    "a float cap in Unicode digits",
    [sel()],
    assets(UNICODE_CAP.replace("\u0662", "\u0662.\u0660")),
  ),
  ...rotated("a revert", revert()),
  ...rotated("friction with default classes", note("--repo", "r")),
  ...rotated("friction with a derived repository", note(), origin("https://github.com/t/widget")),
  ...rotated(
    "a select with a derived repository",
    sel({ repo: null }),
    origin("https://github.com/t/widget"),
  ),
  c("a select with assets next to an archive", [sel()], {
    home: { "assets.yaml": POOLS, "ledger.jsonl.archive-0000000000000001": "{}\n" },
  }),
  d(
    "classified friction with assets next to a rollup",
    [note("--repo", "r", "--category", "unknown", "--severity", "P2")],
    { home: { "assets.yaml": POOLS, "ledger.jsonl": "", "ledger.jsonl.rollup": "{}" } },
  ),
  c("the example assets file", [sel(), fin()], assets(EXAMPLE)),
  c("the example assets file, friction", [note("--repo", "r")], assets(EXAMPLE)),
  c("an empty assets file", [sel()], assets("")),
  c("a capped provider stamps its instance", [sel()], {
    ...assets(POOLS),
    has: rx`"provider_instance":"openai"`,
  }),
  c("another spelling of a pool id stamps the pool", [sel({ provider: "claude" })], {
    ...assets(POOLS),
    has: rx`"provider_instance":"Claude"`,
  }),
  c("a capped select and its complete", [sel({ ref: "item-1" }), fin({ ref: "item-1" })], {
    ...assets(POOLS),
  }),
  c(
    "a harness overlay without ledger settings",
    [sel()],
    assets("harnesses:\n  t3:\n    preferences:\n      low_threshold: 80\n"),
  ),

  c("friction defaults from the built-ins", [note("--repo", "r")], {
    has: rx`"category":"unknown","severity":"P3"`,
  }),
  c("friction defaults from preferences", [note("--repo", "r")], {
    ...assets(
      "preferences:\n  ledger:\n    friction_default_category: navigation\n    friction_default_severity: P1\n",
    ),
    has: rx`"category":"navigation","severity":"P1"`,
  }),
  c("one friction default", [note("--repo", "r", "--severity", "P0")]),

  derived("an https origin", "https://github.com/team/widget.git"),
  derived("an scp origin", "git@github.com:team/widget.git"),
  derived("an ssh origin", "ssh://git@example.com/team/group/widget"),
  c("a Repo-name in the policy", [sel({ repo: null })], {
    work: { "AGENTS.md": "## Orchestration\n\n- Repo-name: gadget\n" },
    setup: origin("https://github.com/team/widget.git"),
    has: rx`"repo":"gadget"`,
  }),
  c("friction with a derived repository", [note()], {
    setup: origin("https://github.com/team/widget.git"),
    has: rx`"repo":"widget"`,
  }),
  underivable("an origin with a password", "https://u:p@github.com/team/widget.git"),
  underivable("a worktree-like origin name", "https://github.com/team/t3-0123abcd.git"),
  underivable("a local origin path", "/srv/git/widget.git"),
  d("no origin", [sel({ repo: null })], { setup: checkout }),
  d("no checkout", [sel({ repo: null })]),
  d("friction with a Ledger policy", [note("--repo", "r")], {
    work: { "AGENTS.md": '## Orchestration\n\n- Ledger: {"friction_default_severity":"P1"}\n' },
    setup: checkout,
  }),

  c("a revert", [revert()], { has: rx`"event":"revert"` }),
  c("a revert with its commits and a note", [
    revert("--pr-head", "ABCDEF1234", "--revert-sha", "0123456", "--note", "broke the build"),
  ]),
  d("a revert with a bad commit", [revert("--pr-head", "xyz")]),
  d("a revert flag on an attempt", [args({}, "--pr-head", "abcdef1")]),

  d("a split layout", [sel()], assets("preferences:\n  ledger:\n    layout: split\n")),
  // `ledger.rotate_bytes`: the tree comparison covers the archive names, modes and rows.
  c("three rows over a small rotation size", [sel(), fin(), sel()], rotateAt("100")),
  c("a rotation size a row does not reach", [sel(), fin()], rotateAt("5000")),
  c("a rotation size of one row and a half", [sel(), fin(), sel()], rotateAt("600 # small")),
  c("rotation switched off", [sel(), sel()], {
    home: { "assets.yaml": ROTATE + "0\n", "ledger.jsonl": "x".repeat(2 ** 21) + "\n" },
  }),
  c("the largest rotation size", [sel()], rotateAt("2147483647")),
  c("the next number follows the last archive", [sel()], {
    home: {
      "assets.yaml": ROTATE + "3\n",
      "ledger.jsonl": "{}\n",
      "ledger.jsonl.archive-0000000000000002": "{}\n",
      "ledger.jsonl.archive-0000000000000041": "",
      "ledger.jsonl.archive-0000000000000099.bak": "",
      "ledger.jsonl.archive-7": "",
    },
  }),
  c("a rotation keeps the mode and an unfinished row", [sel()], {
    home: { "assets.yaml": ROTATE + "3\n", "ledger.jsonl": '{"half":' },
    setup: (box) => chmodSync(join(box.home, "ledger.jsonl"), 0o640),
  }),
  c("a complete reads the select it rotates away", [sel(ITEM), fin(ITEM)], rotateAt("1")),
  ...["", "x".repeat(2 ** 21)].map((body) =>
    d(`a plain select of ${body.length} bytes next to a rollup`, [sel()], {
      home: { "ledger.jsonl": body, "ledger.jsonl.rollup": "{}" },
    }),
  ),
  d("a rotation next to a rollup", [sel()], {
    home: { "assets.yaml": ROTATE + "3\n", "ledger.jsonl": "{}\n", "ledger.jsonl.rollup": "{}" },
  }),
  ...[
    "-1",
    "1.0",
    "&n 100.0",
    "&n 100",
    '"100"',
    "true",
    "2147483648",
    "9".repeat(4301),
    "1e3",
  ].map((size) => d(`a rotation size of ${size.slice(0, 12)}`, [sel()], rotateAt(size))),
  c("a repo alias names the row", [sel()], { ...ALIASED, has: rx`"repo":"s"` }),
  c("a repo alias of the given path", [sel({ repo: "o/r" })], { ...ALIASED, has: rx`"repo":"s"` }),
  c("a repo alias of a derived name", [sel({ repo: null })], {
    ...ALIASED,
    setup: origin("https://github.com/t/r"),
    has: rx`"repo":"s"`,
  }),
  c("a repo alias of friction and revert", [note("--repo", "r"), revert()], ALIASED),
  c("an alias target of 80 characters is shown whole", [note("--repo", "r"), revert()], {
    ...aliasedTo("n".repeat(80)),
    has: rx`"repo":"n{80}"`,
  }),
  ...["n".repeat(81), "\u00e9quipe"].flatMap((name): Case[] =>
    [sel(), note("--repo", "r"), revert()].map((run, index) =>
      d(`run ${index} under the alias target ${name.slice(0, 8)}`, [run], aliasedTo(name)),
    ),
  ),
  d("a select stored under a replaced name", [fin(ITEM)], stored("r")),
  d("a select stored as a path an alias names", [fin(ITEM)], stored("o/r")),
  c("a complete under the alias reads its select", [sel(ITEM), fin(ITEM)], {
    ...ALIASED,
    has: rx`"event":"complete","repo":"s".*"namespace":"s"`,
  }),
  d("an invalid index setting", [sel()], assets("preferences:\n  ledger:\n    index: 3\n")),
  d("a float cap", [sel()], assets("providers:\n  - id: openai\n    max_concurrent: 2.0\n")),
  c("a provider alias stamps the pool", [sel({ provider: "gpt" })], {
    ...assets("providers:\n  - id: openai\n    aliases: [gpt]\n    max_concurrent: 2\n"),
    has: rx`"provider_instance":"openai"`,
  }),
  d("a repeated provider", [sel()], assets("providers:\n  - id: a\n  - id: A\n")),
  d(
    "a harness overlay of the ledger",
    [sel()],
    assets("harnesses:\n  t3:\n    preferences:\n      ledger:\n        layout: split\n"),
  ),
  d("assets that are not a mapping", [sel()], assets("- a\n")),
  d("an invalid index override", [sel()], { env: () => ({ AO_LEDGER_INDEX: "yes" }) }),
];

await runCases(cases);
