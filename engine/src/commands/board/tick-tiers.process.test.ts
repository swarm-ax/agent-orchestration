import { runCases, type Case } from "./harness.process.test.ts";
import { AT_WORK, defers, host, run, usage } from "./tick-tier-fixtures.process.test.ts";

// The batch tick's tier actions (`_tick_tier_actions`): the native pools' settings files, the
// catalog's standard tiers, and the usage rows of the threads at work. Where Python has nothing to
// print or write the tick answers as Python does; anything else defers before the lock. Each
// answered case runs the real orch.py on a twin sandbox.
const DONE = { ...AT_WORK, status: "idle", last_run_outcome: "completed" };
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
  run(
    "an approved Codex tier still gets a dispatch note",
    host({
      ".codex/config.toml": 'service_tier = "fast"\n',
      "assets.yaml": "preferences: {approved_fast: [codex]}\n",
    }),
  ),
  run(
    "two global fast defaults are listed in provider order",
    host({
      ".codex/config.toml": 'service_tier = "fast"\n',
      ".claude/settings.json": '{"fastMode": true}\n',
    }),
  ),
  defers(
    "a global fast default with an expiring approval",
    host({
      ".codex/config.toml": 'service_tier = "fast"\n',
      "assets.yaml":
        "preferences: {approved_fast: [{target: codex, until: 2026-03-05T00:00:00Z}]}\n",
    }),
    "conditional or expiring fast tier settings need Python",
  ),
  defers(
    "a fast Codex tier in TOML with an unmodeled profile",
    host({
      ".codex/config.toml":
        'profile = "p"\nservice_tier = "fast"\n[profiles.p]\nservice_tier = "default"\n',
    }),
    "fast tier settings need Python",
  ),
  // The usage rows of the threads at work.
  run(
    "standard runs of a thread at work",
    host({ "ledger.jsonl": usage("default") + usage("") + usage("auto", "t-1", "claude") }),
  ),
  run("a fast run of another thread", host({ "ledger.jsonl": usage("fast", "t-9") })),
  run(
    "ledger rows separated by CR and CRLF",
    host({ "ledger.jsonl": usage("default").trimEnd() + "\r" + usage("auto").trimEnd() + "\r\n" }),
  ),
  run(
    "a CRLF split at the ledger read boundary",
    host({
      "ledger.jsonl":
        usage("default")
          .trimEnd()
          .padEnd(256 * 1024 - 1) +
        "\r\n" +
        usage("auto"),
    }),
  ),
  run(
    "archived ledger rows separated by CR",
    host({
      "ledger.jsonl.archive-0000000000000001": usage("default").trimEnd() + "\r" + usage("auto"),
    }),
  ),
  defers(
    "a fast run after a CR-only ledger separator",
    host({ "ledger.jsonl": usage("default").trimEnd() + "\r" + usage("fast") }),
    "tier runs need Python",
  ),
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

  run("a fast Codex tier", host({ ".codex/config.toml": 'service_tier = "fast"\n' })),
  defers(
    "a Codex tier in a dotted key",
    host({ ".codex/config.toml": 'profiles.p.service_tier = "default"\n' }),
    "fast tier settings need Python",
  ),
  run("Claude in fast mode", host({ ".claude/settings.json": '{"fastMode": true}\n' })),
  defers(
    "Claude settings Node cannot read",
    host({ ".claude/settings.json": '{"fastMode": NaN}\n' }),
    "fast tier settings need Python",
  ),
  run(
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
  ),
  run(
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
  run(
    "Claude settings in CLAUDE_CONFIG_DIR in fast mode",
    host(
      {},
      {
        files: { "claude-a/settings.json": '{"fastMode": true}\n' },
        vars: { CLAUDE_CONFIG_DIR: "claude-a" },
      },
    ),
  ),
  run(
    "a pool with an empty home falls back to CODEX_HOME",
    host(
      { "assets.yaml": pools("  - id: pool-codex", '    probe: {kind: codex, codex_home: ""}') },
      {
        files: { "codex-a/config.toml": 'service_tier = "fast"\n' },
        vars: { CODEX_HOME: "codex-a" },
      },
    ),
  ),
  run(
    "an empty CODEX_HOME falls back to the default home",
    host({ ".codex/config.toml": 'service_tier = "fast"\n' }, { vars: { CODEX_HOME: "" } }),
  ),
  run(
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
  run(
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
  ),
  defers(
    "a fast run under an escaped key",
    host({
      "ledger.jsonl":
        '{"event": "usage", "source": "codex", "tier_thread": "t-1", "service\\u005ftier": "fast"}\n',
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
];

await runCases(cases);
