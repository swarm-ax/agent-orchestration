import assert from "node:assert/strict";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { runLedgerMutation, type LedgerMutationEnv } from "./entry.ts";
import {
  ASSETS,
  args,
  c,
  checkout,
  d,
  fifo,
  fin,
  git,
  ledgerRow,
  link,
  play,
  root0,
  runCases,
  rx,
  sel,
  skillVersion,
  type Case,
} from "./harness.process.test.ts";

const cases: Case[] = [
  // happy paths: select
  c("select by a reviewer", [sel()], {
    has: rx`^\{"ts":"2026-01-01T00:00:00\+00:00","event":"select","repo":"r","surface":"subagent","complexity":"trivial","risk":"low","provider":"openai","model":"gpt","effort":"low","ui":false,"reviewer":null,"outcome":null,"findings":null,"role":"reviewer","service_tier":"default","quota_multiplier":1,"host_id":"0123456789abcdef0123456789abcdef","idempotency_key":"[0-9a-f]{32}","skill_version":"\d+\.\d+\.\d+"\}\n\Z`,
  }),
  c("select with every optional flag", [
    sel(
      { outcome: "rework" },
      "--ui",
      "--reviewer",
      "abc",
      "--findings",
      "0",
      "--unflagged",
      "2",
      "--provisional",
      "--surface",
      "conversation",
      "--failure-class",
      "tool",
    ),
  ]),
  c("select by an orchestrator", [sel({ role: "orchestrator" }, "--surface", "conversation")]),
  c("select with flags glued by =", [
    "log --repo=r --complexity=frontier --risk=medium --provider=p --model=m"
      .split(" ")
      .concat(["--effort=max", "--role=reviewer", "--now=2026-03-04T05:06:07Z"]),
  ]),
  c("select defaults the event and the role", [args({ event: null })]),
  c("select with quotes and a backslash", [sel({ model: 'a"b\\c', effort: "x/y" })], {
    has: rx`"model":"a\\"b\\\\c","effort":"x\/y"`,
  }),
  c("select with names that are object keys", [
    sel({ model: "__proto__", provider: "constructor" }),
  ]),
  c("select with a long value", [sel({}, "--reviewer", "w".repeat(500))]),
  c("select with a positive offset", [sel({ now: "2026-12-31T23:59:59+05:30" })], {
    has: rx`"ts":"2026-12-31T23:59:59\+05:30"`,
  }),
  c("select with a zero offset spelled -00:00", [sel({ now: "2026-06-01T10:00:00-00:00" })], {
    has: rx`"ts":"2026-06-01T10:00:00\+00:00"`,
  }),
  c("select in the last second of a leap day", [sel({ now: "2028-02-29T23:59:59Z" })]),
  // happy paths: complete
  c("complete without a select", [fin()]),
  c("complete defaults the role to unknown", [fin({ role: null })], {
    has: rx`"select_missing":true,"role":"unknown"`,
  }),
  c("complete by an implementer outside git", [fin({ role: "implementer" })]),
  c("complete with outcome failed and its class", [
    fin({ outcome: "failed" }, "--failure-class", "infra"),
  ]),
  c("complete with outcome quota and its class", [
    fin({ outcome: "quota" }, "--failure-class", "quota"),
  ]),
  c("complete with outcome stall and its class", [
    fin({ outcome: "stall" }, "--failure-class", "unknown"),
  ]),
  c("complete with outcome rework", [fin({ outcome: "rework" })]),
  c("complete with findings", [fin({}, "--findings", "12", "--ui")]),
  // happy paths: several rows, existing files and host identity
  c("two different rows append in order", [sel(), fin()]),
  c("the same command twice appends twice", [sel(), sel()], {
    has: rx`^(?:\{.*"event":"select".*\n){2}\Z`,
  }),
  c("an interrupted row gets its newline back", [sel()], {
    home: { "ledger.jsonl": '{"half":' },
    has: rx`^\{"half":\n\{"ts":"2026-01-01T00:00:00\+00:00"`,
  }),
  c("a complete row is not touched", [sel()], { home: { "ledger.jsonl": ledgerRow + "\n" } }),
  c("corrupt rows are left alone", [sel()], {
    home: { "ledger.jsonl": "not json\n" + ledgerRow + "\n\u0000\n[1]\n" },
  }),
  c("an empty ledger file", [sel()], { home: { "ledger.jsonl": "" } }),
  c("a lock file that already exists", [sel()], { home: { "ledger.jsonl.write.lock.sqlite": "" } }),
  c("a lock file of an earlier release", [sel()], { home: { "ledger.jsonl.lock": "" } }),
  c("rotated archives next to the ledger", [sel()], {
    home: { "ledger.jsonl.archive-0000000000000001": ledgerRow + "\n" },
  }),
  c("the ledger just under the rotation size", [sel()], {
    setup: (box) => {
      writeFileSync(join(box.home, "ledger.jsonl"), "");
      truncateSync(join(box.home, "ledger.jsonl"), 2 * 1024 * 1024 - 1);
    },
  }),
  c("a host identity from AO_HOST_ID", [sel()], {
    state: false,
    env: () => ({ AO_HOST_ID: "host.A-1_b" }),
  }),
  c("a host identity below XDG_STATE_HOME", [sel()], {
    state: false,
    env: (box) => ({ XDG_STATE_HOME: join(box.base, "xdg") }),
    setup: (box) => {
      mkdirSync(join(box.base, "xdg/agent-orchestration"), { recursive: true });
      writeFileSync(join(box.base, "xdg/agent-orchestration/host-id"), "feedbeef\n");
    },
  }),
  c("a host identity without a final newline", [sel()], { state: "abc123" }),
  c("an unrelated sibling file is left alone", [sel()], {
    home: { "notes.txt": "keep\n", "plans/x.md": "# plan\n" },
  }),
  // happy paths: the implementer anchors the checkout
  c("implementer select in a checkout", [args({})], {
    setup: checkout,
    has: rx`"role":"implementer","checkout_head":"[0-9a-f]{40}","service_tier"`,
  }),
  c("implementer complete in a checkout", [fin({ role: "implementer" })], {
    setup: checkout,
    has: rx`"role":"implementer","checkout_head":"[0-9a-f]{40}","service_tier"`,
  }),
  c("a reviewer in a checkout has no anchor", [sel()], {
    setup: checkout,
    has: rx`"role":"reviewer","service_tier"`,
  }),
  c("an empty repository has no HEAD", [args({})], {
    setup: (box) => git(box, "init", "-q", "-b", "main"),
    has: rx`"role":"implementer","service_tier"`,
  }),
  // refusals decided before any write
  c("select without selection flags", [
    args({ complexity: null, risk: null, provider: null, model: null, effort: null }),
  ]),
  c("select with two flags missing", [args({ provider: null, effort: null })]),
  c("select refusal needs no host identity", [args({ model: null })], { state: false }),
  c("complete without all selection flags", [fin({ provider: null, effort: null })]),
  c("refusals leave an existing ledger alone", [args({ model: null })], {
    home: { "ledger.jsonl": ledgerRow + "\n" },
  }),
  // the read-first handlers still answer
  c("history in an empty sandbox", [["history"]]),
  c("ledger-check in an empty sandbox", [["ledger-check"]]),
  c("a friction note without a ref", [["log", "--event", "friction", "--note", "x"]]),
  c("a missing checkout", [["log", "--repo-dir", "no/such"]]),
  c("select with an explicit checkout directory", [sel({}, "--repo-dir", ".")]),
  c("select into an alternate ledger", [sel({}, "--ledger", "l.jsonl")]),
  c("select derives the repository from a plain working directory", [sel({ repo: null })], {
    has: rx`"repo":"work"`,
  }),
  c(
    "select derives the repository from the Git directory without an origin",
    [sel({ repo: null })],
    {
      setup: checkout,
      has: rx`"repo":"work"`,
    },
  ),
  c(
    "select derives the name of the main checkout from a linked worktree",
    [sel({ repo: null }, "--repo-dir", "../wt-linked")],
    {
      setup: (box) => {
        checkout(box);
        git(box, "worktree", "add", "-q", "-b", "linked", "../wt-linked");
      },
      has: rx`"repo":"work"`,
    },
  ),
  c("select accepts an explicit repository key outside the plain-name grammar", [
    sel({ repo: "owner/project with spaces" }),
    sel({ repo: "." }),
  ]),
  c(
    "select falls back to the Git directory for a worktree-like origin name",
    [sel({ repo: null })],
    {
      setup: (box) => {
        checkout(box);
        git(box, "remote", "add", "origin", "https://example.test/owner/wt-branch.git");
      },
      has: rx`"repo":"work"`,
    },
  ),
  c(
    "select decodes a URL path without interpreting its query and fragment",
    [sel({ repo: null })],
    {
      setup: (box) => {
        checkout(box);
        git(box, "remote", "add", "origin", "ssh://git@host.test:2222/owner/real%2Drepo.git/?x#y");
      },
      has: rx`"repo":"real-repo"`,
    },
  ),
  c("select decodes mixed valid, invalid and literal percent escapes", [sel({ repo: null })], {
    setup: (box) => {
      checkout(box);
      git(box, "remote", "add", "origin", "https://host.test/owner/r%2D%FF%ZZ.git");
    },
  }),
  c("select falls back from a remote with a Unicode authority delimiter", [sel({ repo: null })], {
    setup: (box) => {
      checkout(box);
      git(box, "remote", "add", "origin", "https://host：123/owner/remote.git");
    },
    has: rx`"repo":"work"`,
  }),
  c("select reads the path of a scheme-relative origin", [sel({ repo: null })], {
    setup: (box) => {
      checkout(box);
      git(box, "remote", "add", "origin", "//host://");
    },
    has: rx`"repo":"work"`,
  }),
  c("select reads a unicode name in the origin path", [sel({ repo: null })], {
    setup: (box) => {
      checkout(box);
      git(box, "remote", "add", "origin", "https://hôtel.test/owner/café.git");
    },
  }),
  c(
    "select normalizes the explicit repo path before matching aliases",
    [
      sel({ repo: "owner//one/../two" }),
      sel({ repo: "owner\\one" }),
      sel({ repo: " owner/two/ " }),
    ],
    {
      home: { "assets.yaml": "preferences: {ledger: {repo_aliases: {one: r, two: r}}}\n" },
      has: rx`"repo":"r"`,
    },
  ),
  c("select recognizes a long typed repo name from policy", [sel({ repo: null })], {
    work: { ".agents/orchestration.md": `- Repo-name: ${"r".repeat(81)}\n` },
    setup: checkout,
  }),
  c(
    "select uses Python's spelling for a checkout path starting with two slashes",
    [(box) => sel({ repo: null }, "--repo-dir", "/" + box.work)],
    { setup: checkout },
  ),
  c(
    "select expands a checkout path from a relative HOME",
    [sel({ repo: null }, "--repo-dir", "~/../work")],
    {
      env: () => ({ HOME: "../home", AO_HOST_ID: "fixture" }),
      setup: checkout,
    },
  ),
  c(
    "select strips the Git root output before testing for a directory",
    [sel({ repo: null }, "--repo-dir", "space ")],
    {
      setup: (box) => {
        mkdirSync(join(box.work, "space "));
        git({ ...box, work: join(box.work, "space ") }, "init", "-q", "-b", "main");
      },
    },
  ),
  c("select reads a literal tilde in an assets filename", [sel()], {
    work: {
      "~assets.yaml": "preferences: {ledger: {rotate_bytes: 1}}\n",
      "ledger.jsonl": ledgerRow + "\n",
    },
    env: () => ({ [ASSETS]: "~assets.yaml" }),
  }),
  c("select writes to a literal tilde in a ledger filename", [
    sel({}, "--ledger", "~ledger.jsonl"),
  ]),
  ...["1_0", "25_000_000", "2.0", "-1", "2147483648", "null", "false", '"10"', "٢"].map((value) =>
    c(`select rotates according to Python for rotate_bytes ${value}`, [sel()], {
      home: {
        "assets.yaml": `preferences: {ledger: {rotate_bytes: ${value}}}\n`,
        "ledger.jsonl": ledgerRow + "\n",
      },
    }),
  ),
  c(
    "friction uses built-in defaults for invalid preferences",
    [
      [
        "log",
        "--event",
        "friction",
        "--repo",
        "r",
        "--ref",
        "x",
        "--note",
        "summary",
        "--now",
        "2026-01-01T00:00:00+00:00",
      ],
    ],
    {
      home: {
        "assets.yaml":
          "preferences: {ledger: {friction_default_category: invalid, friction_default_severity: false}}\n",
      },
    },
  ),
  c("select scans with the index disabled even if index settings are invalid", [sel()], {
    env: () => ({ AO_LEDGER_INDEX: "0" }),
    home: {
      "assets.yaml": "preferences: {ledger: {index: null, index_retry_min_us: 1.0}}\n",
    },
  }),
  c("select does not count an integral float as a pool cap", [sel({ provider: "p" })], {
    home: { "assets.yaml": "providers: [{id: p, max_concurrent: 1.0}]\n" },
  }),
  c(
    "select canonicalizes a Unicode provider pool id using casefold",
    [sel({ provider: "strasse" })],
    {
      home: { "assets.yaml": "providers: [{id: Straße, max_concurrent: 2}]\n" },
    },
  ),
  c("select reads a null assets document as an empty mapping", [sel()], {
    home: { "assets.yaml": "null\n" },
  }),
  c("select uses the single store for an unrecognized layout string", [sel()], {
    home: { "assets.yaml": "preferences: {ledger: {layout: unknown}}\n" },
  }),
  c("select ignores rotation settings from its active harness overlay", [sel()], {
    env: () => ({ CODEX_THREAD_ID: "fixture" }),
    home: {
      "assets.yaml":
        "harnesses: {codex: {preferences: {ledger: {rotate_bytes: 1, layout: split}}}}\n",
      "ledger.jsonl": ledgerRow + "\n",
    },
  }),
  ...["codex", "t3"].map((scope) =>
    c(
      `friction reads defaults from the calling harness only (${scope})`,
      [
        [
          "log",
          "--event",
          "friction",
          "--repo",
          "r",
          "--ref",
          "x",
          "--note",
          "summary",
          "--now",
          "2026-01-01T00:00:00+00:00",
        ],
      ],
      {
        env: () => ({ CODEX_THREAD_ID: "fixture" }),
        home: {
          "assets.yaml": `harnesses: {${scope}: {preferences: {ledger: {friction_default_severity: P0}}}}\n`,
        },
      },
    ),
  ),
  // opaque host identities are written as Python writes them; unusable files fail closed
  c("a host identity with a space", [sel()], { state: "two words\n" }),
  d("an empty host identity", [sel()], { state: "" }),
  c("two lines of host identity", [sel()], { state: "abc\ndef\n" }),
  c("a host identity that is too long", [sel()], { state: "a".repeat(129) + "\n" }),
  c("a non-ASCII host identity", [sel()], { state: "caf\u00e9\n" }),
  d("a host identity that is a directory", [sel()], {
    state: false,
    setup: (box) =>
      mkdirSync(join(box.home, ".local/state/agent-orchestration/host-id"), { recursive: true }),
  }),
  d("a host identity that is a FIFO", [sel()], {
    state: false,
    setup: (box) => {
      mkdirSync(join(box.home, ".local/state/agent-orchestration"), { recursive: true });
      fifo(join(box.home, ".local/state/agent-orchestration/host-id"));
    },
  }),
  d("a dangling host identity link", [sel()], {
    state: false,
    setup: (box) => {
      mkdirSync(join(box.home, ".local/state/agent-orchestration"), { recursive: true });
      symlinkSync("gone", join(box.home, ".local/state/agent-orchestration/host-id"));
    },
  }),
  c("an AO_HOST_ID with a space", [sel()], { env: () => ({ AO_HOST_ID: "a b" }) }),
  d("a relative XDG_STATE_HOME", [sel()], { env: () => ({ XDG_STATE_HOME: "rel" }) }),
  d("no HOME at all", [sel()], { unset: ["HOME"], state: false }),
  // fail closed: assets and ledger state
  c("assets.yaml present", [sel()], { home: { "assets.yaml": "providers: []\n" } }),
  d("assets.yaml is a dangling link", [sel()], {
    setup: (box) => link(box, "assets.yaml", "gone"),
  }),
  c("assets.yaml is a link to a file", [sel()], {
    home: { "real.yaml": "x: 1\n" },
    setup: (box) => link(box, "assets.yaml", "real.yaml"),
  }),
  d("the assets directory is a file", [sel()], {
    home: { blocker: "not a directory\n" },
    assetsAt: "blocker/assets.yaml",
  }),
  d("a ledger that is a dangling link", [sel()], {
    setup: (box) => link(box, "ledger.jsonl", "gone"),
  }),
  d("a ledger that is a link to a file", [sel()], {
    home: { "real.jsonl": ledgerRow + "\n" },
    setup: (box) => link(box, "ledger.jsonl", "real.jsonl"),
  }),
  d("a ledger that is a link to /dev/zero", [sel()], {
    setup: (box) => link(box, "ledger.jsonl", "/dev/zero"),
  }),
  d("a ledger that is a FIFO", [sel()], { setup: (box) => fifo(join(box.home, "ledger.jsonl")) }),
  d("a ledger that is a directory", [sel()], {
    setup: (box) => mkdirSync(join(box.home, "ledger.jsonl")),
  }),
  c("a ledger at the rotation size", [sel()], {
    setup: (box) => {
      writeFileSync(join(box.home, "ledger.jsonl"), "");
      truncateSync(join(box.home, "ledger.jsonl"), 2 * 1024 * 1024);
    },
  }),
  d("an unreadable ledger", [sel()], {
    skip: root0,
    home: { "ledger.jsonl": ledgerRow + "\n" },
    setup: (box) => chmodSync(join(box.home, "ledger.jsonl"), 0),
  }),
  d("a read-only ledger", [sel()], {
    skip: root0,
    home: { "ledger.jsonl": ledgerRow + "\n" },
    setup: (box) => chmodSync(join(box.home, "ledger.jsonl"), 0o444),
  }),
  d("a read-only assets directory", [sel()], {
    skip: root0,
    setup: (box) => chmodSync(box.home, 0o555),
  }),
  d("a lock file that is a link", [sel()], {
    setup: (box) => link(box, "ledger.jsonl.write.lock.sqlite", "gone"),
  }),
  d("a lock file that is a FIFO", [sel()], {
    setup: (box) => fifo(join(box.home, "ledger.jsonl.write.lock.sqlite")),
  }),
  d("an order file", [sel()], { home: { "ledger.jsonl.order": "M" } }),
  d("a usage stream", [sel()], { home: { "ledger.jsonl.usage.jsonl": "" } }),
  d("GIT_OBJECT_DIRECTORY would be dropped", [args({})], {
    env: () => ({ GIT_OBJECT_DIRECTORY: "/nonexistent" }),
  }),
  c("no explicit ledger location with --now", [sel()], {
    assetsAt: ".config/agent-orchestration/assets.yaml",
    unset: [ASSETS],
  }),
  // fail closed: arguments the oracle parses its own way
  d("a NUL in a value", [sel({ model: "a\u0000b" })]),
  d("a non-ASCII value", [sel({ model: "caf\u00e9" })]),
  d("a control character in a value", [sel({ model: "a\tb" })]),
  d("an empty value", [sel({ model: "" })]),
  d("a value starting with a dash", [sel({ model: "-x" })]),
  c("a repeated flag", [sel({}, "--model", "again")]),
  d("an abbreviated flag", [["log", "--rep", "r"]]),
  d("a prototype name as a flag", [sel({}, "--__proto__", "x")]),
  d("a constructor flag", [sel({}, "--constructor", "x")]),
  d("a positional", [sel({}, "extra")]),
  ...[
    "--dry-run|--idempotency-key k",
    "--rubric size=1|--service-tier fast|--surface-rule r",
    "--failure-stage dispatch|--handback|--json",
  ]
    .flatMap((group) => group.split("|"))
    .map((flags) => d(`unsupported ${flags.split(" ")[0]}`, [sel({}, ...flags.split(" "))])),
  c("a relative --assets", [sel({}, "--assets", "a.yaml")]),
  c("full on an unreferenced select", [sel({}, "--full")]),
  c("select and complete ignore a URL in --note as Python does", [
    sel({}, "--note", "see https://example.test/jobs/2"),
    fin({}, "--note=https://example.test/jobs/2"),
  ]),
  d("an unsupported flag with a URL still defers without writing", [
    sel({}, "--model=https://example.test/model"),
  ]),
  c("catalog unused by an unreferenced select", [sel({}, "--catalog", "c.yaml")]),
  c("revert derives the repo outside a checkout", [
    ["log", "--event", "revert", "--ref", "x", "--now", "2026-01-01T00:00:00+00:00"],
  ]),
  c("a bad choice for --risk", [sel({ risk: "extreme" })]),
  c("a bad choice for --role", [sel({ role: "boss" })]),
  d("a handback outcome", [fin({ outcome: "incomplete" })]),
  c("a failed outcome without a class", [fin({ outcome: "failed" })]),
  c("a quota outcome without a class", [fin({ outcome: "quota" })]),
  c('repository "a/b" names its last segment', [sel({ repo: "a/b" })]),
  ...[".hidden", "a b", "a".repeat(81), ".."].map((repo) =>
    c(`repository ${JSON.stringify(repo)}`, [sel({ repo })]),
  ),
  ...["-r", "r\n"].map((repo) => d(`repository ${JSON.stringify(repo)}`, [sel({ repo })])),
  ...["-1", "+1", "01", "1234567890", " 1"].map((count) =>
    d(`findings ${JSON.stringify(count)}`, [sel({ findings: count })]),
  ),
  ...["1.5", "abc"].map((count) => c(`findings ${count} is refused`, [sel({ findings: count })])),
  ...[
    "2026-01-01|2026-01-01T00:00:00|2026-01-01 00:00:00+00:00|2026-01-01T00:00:00.5+00:00",
    "2026-01-01T00:00:00z|2026-13-01T00:00:00Z|2026-02-29T00:00:00Z|2026-01-01T24:00:00Z",
    "2026-01-01T00:60:00Z|2026-01-01T00:00:60Z|2026-01-01T00:00:00+24:00|0000-01-01T00:00:00Z",
    "2026-01-01T00:00:00+00:60|0999-01-01T00:00:00Z|20260101T000000Z|yesterday",
  ]
    .flatMap((group) => group.split("|"))
    .map((now) => d(`--now ${now}`, [sel({ now })])),
];

await runCases(cases);

const reportLanguage = (tag: string): string[] => [
  "report",
  "--event",
  "e",
  "--kind",
  "update",
  "--conversation-language",
  tag,
  "--now",
  "2026-01-01T00:00:00Z",
];
const ownerLanguagePolicy = {
  ".agents/orchestration.md":
    "# Orchestration policy\n\n- Repo-name: orchard\n- Owner-language: fr\n",
};
await runCases([
  c("report prefers the policy language to the conversation language", [reportLanguage("es")], {
    work: ownerLanguagePolicy,
    home: { "assets.yaml": "preferences: {owner_language: invalid_tag}\n" },
    has: rx`"event":"report"`,
  }),
  c(
    "report prefers the assets language to the policy and conversation languages",
    [reportLanguage("es")],
    {
      work: ownerLanguagePolicy,
      home: { "assets.yaml": "preferences: {owner_language: pt-BR}\n" },
      has: rx`"event":"report"`,
    },
  ),
  c(
    "report refuses an invalid conversation language before recording",
    [reportLanguage("es_419")],
    {
      work: ownerLanguagePolicy,
      home: { "assets.yaml": "preferences: {owner_language: pt-BR}\n" },
    },
  ),
]);

await test("a row without --now carries the local clock like the oracle", () => {
  const base = mkdtempSync(join(tmpdir(), "ledger-mut-"));
  const box = join(base, "box");
  const spec = c("clock", [sel({ now: null })]);
  try {
    const stamps = [true, false].map((port) => {
      const firstSecond = Math.floor(Date.now() / 1000) * 1000;
      const ran = play(spec, box, port);
      const finishedAt = Date.now();
      assert.equal(ran.results[0]?.code, 0, JSON.stringify(ran.results));
      const { ts: stamp } = JSON.parse(readFileSync(join(box, "home/ledger.jsonl"), "utf8")) as {
        ts: string;
      };
      assert.match(stamp, rx`^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}\Z`);
      const ms = Date.parse(stamp);
      assert.ok(ms >= firstSecond && ms <= finishedAt, stamp);
      return stamp;
    });
    assert.equal(stamps[0]?.slice(19), stamps[1]?.slice(19), "same UTC offset");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

await test("the dispatcher answers the six ledger commands and defers every other command", () => {
  const input = (env: Record<string, string>): LedgerMutationEnv => ({
    cwd: tmpdir(),
    assetsPath: join(tmpdir(), "no-such-dir", "assets.yaml"),
    env,
    skillVersion,
  });
  for (const command of ["log", "history", "report", "ledger-check", "handback", "digest", "plan"])
    assert.equal(
      runLedgerMutation(command, ["--no-such-flag"], input({})).status,
      "defer",
      command,
    );
  const bad = { ...input({}), skillVersion: "v1" };
  assert.equal(runLedgerMutation("log", sel().slice(1), bad).status, "defer");
});
