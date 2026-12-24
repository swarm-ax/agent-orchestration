import { runCases, tick, type Case } from "./harness.process.test.ts";

// The batch tick's tier actions (`_tick_tier_actions`): the native pools' settings files, the
// catalog's standard tiers, and the usage rows of the threads at work. Where Python has nothing to
// print or write the tick answers as Python does; anything else defers before the lock. Each
// answered case runs the real orch.py on a twin sandbox.
const NOW = ["--now", "2026-03-04T05:06:07Z"];
const PLAN = [
  "# plan",
  "",
  "## Current state",
  "",
  "- Owner thread: owner-1",
  "",
  "### Items",
  "| ID | Item | State | Needs owner | Threads |",
  "| --- | --- | --- | --- | --- |",
  "| a-1 | a-1 title | in progress | no | t-1 |",
  "",
].join("\n");
const AT_WORK = {
  id: "t-1",
  status: "running",
  last_run_outcome: "unknown",
  last_activity_at: "2026-03-04T05:00:00Z",
};
const DONE = { ...AT_WORK, status: "idle", last_run_outcome: "completed" };
const usage = (tier: string, thread = "t-1", source = "codex"): string =>
  JSON.stringify({
    event: "usage",
    ts: "2026-03-04T04:00:00Z",
    source,
    tier_thread: thread,
    service_tier: tier,
  }) + "\n";
/** A standard T3 run of `t-1` on pool `pool-x` with model `m-x`, which Python weighs by its quirks. */
const T3_RUN = {
  "ledger.jsonl":
    JSON.stringify({
      event: "usage",
      ts: "2026-03-04T04:00:00Z",
      source: "t3",
      provider: "pool-x",
      model: "m-x",
      tier_thread: "t-1",
      service_tier: "default",
    }) + "\n",
};

/** A plans folder with one supervised item on thread `t-1`, a snapshot of `threads`, and `home`. */
function host(
  home: Record<string, string>,
  extra: Partial<Case> = {},
  threads: unknown[] = [AT_WORK],
): Partial<Case> {
  return {
    ...extra,
    files: { "s.json": JSON.stringify({ threads }), ...extra.files },
    home: { "plans/p.md": PLAN, ...home },
    homeDirs: ["plans"],
    mutates: true,
  };
}
const run = (name: string, extra: Partial<Case>): Case =>
  tick(name, ["--snapshot", "s.json", ...NOW], extra);
const defers = (name: string, extra: Partial<Case>, reason: string): Case =>
  run(name, { ...extra, mutates: false, defers: true, reason });
const pools = (...lines: string[]): string => ["providers:", ...lines].join("\n") + "\n";

const cases: Case[] = [
  // The pools Python reads a settings file for.
  run(
    "pools with their own homes and standard settings",
    host(
      {
        "assets.yaml": pools(
          "  - id: pool-codex",
          "    probe: {kind: codex, codex_home: codex-a}",
          "  - id: pool-claude",
          "    probe: {kind: claude, config_dir: claude-a}",
          "  - id: pool-other",
        ),
      },
      {
        files: {
          "codex-a/config.toml": 'model = "m"\nservice_tier = "default"  # standard\n',
          "claude-a/settings.json": '{"fastMode": false, "model": "m"}\n',
        },
      },
    ),
  ),
  run(
    "an avoided pool's fast settings",
    host(
      {
        "assets.yaml": pools(
          "  - id: pool-codex",
          "    policy: avoid",
          "    probe: {kind: codex, codex_home: codex-a}",
        ),
      },
      { files: { "codex-a/config.toml": 'service_tier = "fast"\n' } },
    ),
  ),
  run(
    "a pool named after a native kind",
    host({ "assets.yaml": pools("  - id: Claude"), ".claude/settings.json": "{}\n" }),
  ),
  run(
    "native pools that pay per use or set no policy",
    host(
      {
        "assets.yaml": pools(
          "  - id: pool-codex",
          "    probe: {kind: codex, codex_home: codex-a}",
          "  - id: codex",
          "    policy: null",
          "  - id: pool-claude",
          "    probe: {kind: claude, config_dir: claude-a}",
          "  - id: claude",
          "    pay_per_use: true",
        ),
        ".codex/config.toml": 'service_tier = "fast"\n',
        ".claude/settings.json": '{"fastMode": true}\n',
      },
      {
        files: {
          "codex-a/config.toml": 'service_tier = "default"\n',
          "claude-a/settings.json": "{}\n",
        },
      },
    ),
  ),
  run(
    "Codex settings with standard tiers in profiles",
    host({
      ".codex/config.toml":
        'profile = "p"\nservice_tier = "auto"\n\n[profiles.p]\nservice_tier = "standard"\n',
    }),
  ),
  run("Claude settings that are not an object", host({ ".claude/settings.json": "[true]\n" })),
  run(
    "a Codex home under the tilde",
    host({ "c/config.toml": 'service_tier = "default"\n' }, { vars: { CODEX_HOME: "~/c" } }),
  ),
  run("a settings folder where a file would be", {
    ...host({}),
    homeDirs: ["plans", ".codex/config.toml"],
  }),
  // Fast approvals and the local catalog only matter for a fast tier.
  run(
    "fast approvals with nothing fast",
    host({ "assets.yaml": "preferences:\n  approved_fast:\n    - target: pool-codex\n" }),
  ),
  run(
    "a local catalog that keeps the standard tiers",
    host({ "catalog.local.yaml": "models: []\n" }),
  ),
  // The usage rows of the threads at work.
  run(
    "standard runs of a thread at work",
    host({ "ledger.jsonl": usage("default") + usage("") + usage("auto", "t-1", "claude") }),
  ),
  run("a fast run of another thread", host({ "ledger.jsonl": usage("fast", "t-9") })),
  run(
    "a fast run of a thread no longer at work",
    host({ "ledger.jsonl": usage("fast") }, {}, [DONE]),
  ),
  run(
    "a fast run with the fast flag off",
    host({
      "ledger.jsonl": usage("fast"),
      "assets.yaml": "preferences:\n  usage:\n    flag_unapproved_fast: false\n",
    }),
  ),
  run(
    "rows that are not usage rows",
    host({
      "ledger.jsonl":
        JSON.stringify({ event: "select", tier_thread: "t-1", service_tier: "fast" }) +
        "\nnot json\n",
    }),
  ),
  // The launcher's variables and the native binary's build stamps, which Python's tick never reads.
  ...[
    "AO_BIN_PATH",
    "AO_OFFLINE",
    "AO_NO_DAEMON",
    "AO_BUILD_ENGINE_VERSION",
    "AO_BUILD_SOURCE_TREE",
  ].map((name) => run(`${name}, which Python never reads`, host({}, { vars: { [name]: "1" } }))),

  defers(
    "a fast Codex tier",
    host({ ".codex/config.toml": 'service_tier = "fast"\n' }),
    "fast tier settings need Python",
  ),
  defers(
    "a flex Codex tier",
    host(
      {},
      {
        files: { "codex-a/config.toml": 'service_tier = "flex"\n' },
        vars: { CODEX_HOME: "codex-a" },
      },
    ),
    "fast tier settings need Python",
  ),
  defers(
    "a Codex tier in a dotted key",
    host({ ".codex/config.toml": 'profiles.p.service_tier = "default"\n' }),
    "fast tier settings need Python",
  ),
  defers(
    "Claude in fast mode",
    host({ ".claude/settings.json": '{"fastMode": true}\n' }),
    "fast tier settings need Python",
  ),
  defers(
    "Claude settings Node cannot read",
    host({ ".claude/settings.json": '{"fastMode": NaN}\n' }),
    "fast tier settings need Python",
  ),
  defers(
    "a pool's own fast settings",
    host(
      {
        "assets.yaml": pools(
          "  - id: pool-claude",
          "    probe: {kind: claude, config_dir: claude-a}",
        ),
      },
      { files: { "claude-a/settings.json": '{"fastMode": true}\n' } },
    ),
    "fast tier settings need Python",
  ),
  defers(
    "a native pool without a probe whose groups may be avoided",
    host(
      {
        "assets.yaml": pools(
          "  - id: pool-codex",
          "    probe: {kind: codex, codex_home: codex-a}",
          "  - id: codex",
          "    policy: spend-first",
          "    groups: [{name: g, policy: avoid}]",
        ),
        ".codex/config.toml": 'service_tier = "fast"\n',
      },
      { files: { "codex-a/config.toml": 'service_tier = "default"\n' } },
    ),
    "fast tier settings need Python",
  ),
  defers(
    "a home that is not absolute",
    host({}, { vars: { HOME: "rel" } }),
    "tier settings path needs Python",
  ),
  defers("no home", host({}, { vars: { HOME: undefined } }), "tier settings path needs Python"),
  defers(
    "a settings FIFO",
    { ...host({}), homeFifos: [".codex/config.toml"], homeDirs: ["plans", ".codex"] },
    "tier settings file needs Python",
  ),
  defers(
    "a home of another user",
    host({}, { vars: { CODEX_HOME: "~root/c" } }),
    "tier settings path needs Python",
  ),
  defers(
    "a local quirk that drops a standard tier",
    host({ "catalog.local.yaml": "quirks:\n  codex: {standard_service_tiers: [default]}\n" }),
    "local quirks change the standard tiers",
  ),
  defers(
    "a fast run of a thread at work",
    host({ "ledger.jsonl": usage("fast") }),
    "tier runs need Python",
  ),
  defers(
    "a fast run in a ledger archive",
    host({
      "ledger.jsonl.archive-0000000000000001": usage("priority"),
      "ledger.jsonl": usage("default"),
    }),
    "tier runs need Python",
  ),
  defers(
    "assets the host layer cannot read",
    host({ "assets.yaml": "unknown_section: 1\n" }),
    "assets hold a section that is not modelled",
  ),
  // Pins: each holds one branch of the guards above.
  run(
    "an indented single-quoted Codex tier with a CRLF",
    host({ ".codex/config.toml": "  service_tier = 'auto'\r\n" }),
  ),
  run("Claude settings that are a number", host({ ".claude/settings.json": "5\n" })),
  run("a standard run named standard", host({ "ledger.jsonl": usage("standard") })),
  run(
    "a run whose tier is not a string",
    host({
      "ledger.jsonl":
        JSON.stringify({ event: "usage", tier_thread: "t-1", service_tier: 5 }) + "\n",
    }),
  ),
  run(
    "a standard run of a provider that is no pool ID",
    host({
      "assets.yaml": "providers: []\n",
      "ledger.jsonl":
        JSON.stringify({
          event: "usage",
          source: "codex",
          provider: "pool\u0100",
          tier_thread: "t-1",
          service_tier: "default",
        }) + "\n",
    }),
  ),
  run(
    "a row that mentions usage but is no usage row",
    host({
      "ledger.jsonl":
        JSON.stringify({
          event: "select",
          note: "usage",
          tier_thread: "t-1",
          service_tier: "fast",
        }) + "\n",
    }),
  ),
  run(
    "a split ledger and no thread at work",
    host({ "assets.yaml": "preferences:\n  ledger:\n    layout: split\n" }, {}, [DONE]),
  ),
  defers(
    "a split ledger and a thread at work",
    host({ "assets.yaml": "preferences:\n  ledger:\n    layout: split\n" }),
    "ledger.layout needs Python",
  ),
  defers(
    "a Codex tier under an escaped key",
    host({ ".codex/config.toml": '"service\\u005Ftier" = "fast"\n' }),
    "fast tier settings need Python",
  ),
  defers(
    "a Codex settings file over 1 MiB",
    host({ ".codex/config.toml": "#" + "x".repeat(1 << 20) + "\n" }),
    "tier settings file needs Python",
  ),
  defers(
    "Claude settings in CLAUDE_CONFIG_DIR in fast mode",
    host(
      {},
      {
        files: { "claude-a/settings.json": '{"fastMode": true}\n' },
        vars: { CLAUDE_CONFIG_DIR: "claude-a" },
      },
    ),
    "fast tier settings need Python",
  ),
  defers(
    "a pool with an empty home falls back to CODEX_HOME",
    host(
      { "assets.yaml": pools("  - id: pool-codex", '    probe: {kind: codex, codex_home: ""}') },
      {
        files: { "codex-a/config.toml": 'service_tier = "fast"\n' },
        vars: { CODEX_HOME: "codex-a" },
      },
    ),
    "fast tier settings need Python",
  ),
  defers(
    "an empty CODEX_HOME falls back to the default home",
    host({ ".codex/config.toml": 'service_tier = "fast"\n' }, { vars: { CODEX_HOME: "" } }),
    "fast tier settings need Python",
  ),
  defers(
    "a native pool named Claude beside a pool with its own home",
    host(
      {
        "assets.yaml": pools(
          "  - id: pool-claude",
          "    probe: {kind: claude, config_dir: claude-a}",
          "  - id: Claude",
        ),
        ".claude/settings.json": '{"fastMode": true}\n',
      },
      { files: { "claude-a/settings.json": "{}\n" } },
    ),
    "fast tier settings need Python",
  ),
  defers(
    "a pool whose ID another pool claims as an alias",
    host(
      {
        "assets.yaml": pools(
          "  - id: pool-codex",
          "    probe: {kind: codex, codex_home: codex-a}",
          "  - id: pool-b",
          "    aliases: [pool-codex]",
        ),
      },
      { files: { "codex-a/config.toml": 'service_tier = "default"\n' } },
    ),
    "ambiguous provider alias",
  ),
  defers(
    "a standard run of an alias two pools claim",
    host({
      "assets.yaml": pools(
        "  - id: pool-a",
        "    aliases: [shared]",
        "  - id: pool-b",
        "    aliases: [shared]",
      ),
      "ledger.jsonl":
        JSON.stringify({
          event: "usage",
          provider: "shared",
          tier_thread: "t-1",
          service_tier: "default",
        }) + "\n",
    }),
    "ambiguous provider alias",
  ),
  // Pins for the branches the first mutant run left open.
  run(
    "a standard Codex tier without spaces",
    host({ ".codex/config.toml": 'service_tier="default"\n' }),
  ),
  run(
    "a fast run of a plan's thread the snapshot does not show",
    host({ "ledger.jsonl": usage("fast") }, {}, []),
  ),
  defers(
    "a native pool whose probe names no kind",
    host(
      {
        "assets.yaml": pools(
          "  - id: pool-codex",
          "    probe: {kind: codex, codex_home: codex-a}",
          "  - id: codex",
          "    probe: {codex_home: codex-b}",
        ),
        ".codex/config.toml": 'service_tier = "fast"\n',
      },
      {
        files: {
          "codex-a/config.toml": 'service_tier = "default"\n',
          "codex-b/config.toml": 'service_tier = "default"\n',
        },
      },
    ),
    "fast tier settings need Python",
  ),
  defers(
    "a fast run under an escaped key",
    host({
      "ledger.jsonl": '{"event": "usage", "tier_thread": "t-1", "service\\u005ftier": "fast"}\n',
    }),
    "tier runs need Python",
  ),
  // `_provider_quirk` looks a run's probe kind and model family up as dict keys: Python fails on a
  // list or a mapping, after it has written the claim.
  defers(
    "a probe kind that is a list",
    host({ "assets.yaml": pools("  - id: pool-x", "    probe: {kind: [codex]}"), ...T3_RUN }),
    "probe kind needs Python",
  ),
  defers(
    "a probe kind that is a mapping",
    host({ "assets.yaml": pools("  - id: pool-x", "    probe: {kind: {name: codex}}"), ...T3_RUN }),
    "probe kind needs Python",
  ),
  run(
    "an avoided pool whose probe kind is a list",
    host({
      "assets.yaml": pools("  - id: pool-x", "    policy: avoid", "    probe: {kind: [codex]}"),
      ...T3_RUN,
    }),
  ),
  run(
    "a probe kind that is an empty list",
    host({ "assets.yaml": pools("  - id: pool-x", "    probe: {kind: []}"), ...T3_RUN }),
  ),
  defers(
    "a local model whose family is a list",
    host({ "catalog.local.yaml": "models:\n  - id: m-x\n    family: [openai]\n", ...T3_RUN }),
    "catalog family needs Python",
  ),
  defers(
    "a local model whose family is a mapping",
    host({ "catalog.local.yaml": "models:\n  - id: m-x\n    family: {name: openai}\n", ...T3_RUN }),
    "catalog family needs Python",
  ),
  run(
    "a local model whose family is a list, with no thread at work",
    host({ "catalog.local.yaml": "models:\n  - id: m-x\n    family: [openai]\n", ...T3_RUN }, {}, [
      DONE,
    ]),
  ),
  // Python's `json.loads` decides each line: it skips what it cannot decode, reads `NaN`, and raises
  // RecursionError on a line nested far enough, which the reader yields at 200 opening brackets.
  run(
    "a usage line Python cannot decode",
    host({
      "ledger.jsonl": '{"event": "usage", "tier_thread": "t-1", "service_tier": "default"\n',
    }),
  ),
  defers(
    "a line nested 100,000 deep that names no tier",
    host({ "ledger.jsonl": "[".repeat(100_000) + "]".repeat(100_000) + "\n" }),
    "JSON nests too deep to decide Python's RecursionError",
  ),
  run(
    "a standard usage row nested 50 deep",
    host({
      "ledger.jsonl": usage("default").replace(
        '"event"',
        `"x":${"[".repeat(50)}${"]".repeat(50)},"event"`,
      ),
    }),
  ),
  run(
    "a standard usage row with 250 small objects",
    host({
      "ledger.jsonl": usage("default").replace(
        '"event"',
        `"x":[${Array(250).fill("{}").join(",")}],"event"`,
      ),
    }),
  ),
  defers(
    "a fast usage row with NaN",
    host({ "ledger.jsonl": usage("fast").replace('"event"', '"x":NaN,"event"') }),
    "tier runs need Python",
  ),
  defers(
    "a standard usage row nested 300 deep in objects",
    host({
      "ledger.jsonl": usage("default").replace(
        '"event"',
        `"x":${'{"a":'.repeat(300)}0${"}".repeat(300)},"event"`,
      ),
    }),
    "JSON nests too deep to decide Python's RecursionError",
  ),
  run(
    "a standard usage row with an integer past 2**53",
    host({
      "ledger.jsonl": usage("default").replace('"event"', '"tokens":12345678901234567890,"event"'),
    }),
  ),
  run(
    "a standard usage row with NaN",
    host({ "ledger.jsonl": usage("default").replace('"event"', '"x":NaN,"event"') }),
  ),
  run(
    "a list line with NaN around a fast usage row",
    host({
      "ledger.jsonl": '[NaN, {"event": "usage", "tier_thread": "t-1", "service_tier": "fast"}]\n',
    }),
  ),
  // Read as entries, these pairs would spell a fast usage row; Python skips a list.
  run(
    "a list line of pairs that spell a fast usage row",
    host({
      "ledger.jsonl":
        '[["event", "usage"], ["tier_thread", "t-1"], ["service_tier", "fast"], {"event": "usage"}, NaN]\n',
    }),
  ),
];

await runCases(cases);
