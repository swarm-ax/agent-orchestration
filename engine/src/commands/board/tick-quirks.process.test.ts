import { runCases, type Case } from "./harness.process.test.ts";
import { defers, host, run, usage } from "./tick-tier-fixtures.process.test.ts";

// The tiers a pool keeps standard (R3 of #1853's review): `_is_fast_tier` reads
// `standard_service_tiers` from the merged catalog's first quirk key that sets them, so a tier such
// as the bundled catalog's `flex` for Codex answers as Python does. A key, name or row the engine
// does not model still defers. Each answered case runs the real orch.py on a twin sandbox.
const row = (fields: Record<string, string>): string =>
  JSON.stringify({ event: "usage", ts: "2026-03-04T04:00:00Z", tier_thread: "t-1", ...fields }) +
  "\n";
const t3 = (fields: Record<string, string>): string =>
  row({ source: "t3", provider: "pool-x", service_tier: "flex", ...fields });
/** A local quirk that keeps the standard tiers and `extra` standard for `key`. */
const keeps = (key: string, ...extra: string[]): string =>
  `quirks:\n  ${key}: {standard_service_tiers: [${["default", "standard", "auto", ...extra].join(", ")}]}\n`;
const pools = (...lines: string[]): string => ["providers:", ...lines].join("\n") + "\n";
const RUN = "tier runs need Python";
const SETTINGS = "fast tier settings need Python";

const cases: Case[] = [
  // Runs of a thread at work, weighed under the native pools of their source.
  run("a Codex run on flex", host({ "ledger.jsonl": usage("flex") })),
  run("a Codex run on Flex", host({ "ledger.jsonl": usage("Flex") })),
  run("a Codex run on flex with spaces", host({ "ledger.jsonl": usage(" flex ") })),
  run("a Codex run on a blank tier", host({ "ledger.jsonl": usage("  ") })),
  defers("a Claude run on flex", host({ "ledger.jsonl": usage("flex", "t-1", "claude") }), RUN),
  run(
    "a fast run with neither a source nor a pool",
    host({ "ledger.jsonl": row({ service_tier: "fast" }) }),
  ),
  defers(
    "a Codex run on flex once a local quirk drops it",
    host({ "ledger.jsonl": usage("flex"), "catalog.local.yaml": keeps("codex") }),
    RUN,
  ),
  defers(
    "a Codex run on flex in the one native pool, whose quirk drops it",
    host({
      "assets.yaml": pools("  - id: pool-a", "    probe: {kind: codex}"),
      "ledger.jsonl": usage("flex"),
      "catalog.local.yaml": keeps("pool-a"),
    }),
    RUN,
  ),
  run(
    "a Codex run on flex that one of two native pools keeps standard",
    host({
      "assets.yaml": pools(
        "  - id: pool-a",
        "    probe: {kind: codex}",
        "  - id: pool-b",
        "    probe: {kind: codex}",
      ),
      "ledger.jsonl": usage("flex"),
      "catalog.local.yaml": keeps("pool-a"),
    }),
  ),
  // A pool the row names: its own key comes first, then its canonical ID; a model only weighs on T3.
  run(
    "a Codex run on flex in its own pool with a model",
    host({
      "ledger.jsonl": row({
        source: "codex",
        provider: "pool-x",
        service_tier: "flex",
        model: "m-x",
      }),
    }),
  ),
  defers(
    "a Codex run on flex in a pool whose quirk drops it",
    host({
      "ledger.jsonl": row({ source: "codex", provider: "pool-x", service_tier: "flex" }),
      "catalog.local.yaml": keeps("pool-x"),
    }),
    RUN,
  ),
  defers(
    "a Codex run on flex through an alias of a pool whose quirk drops it",
    host({
      "assets.yaml": pools("  - id: pool-c", "    aliases: [alias-c]"),
      "ledger.jsonl": row({ source: "codex", provider: "alias-c", service_tier: "flex" }),
      "catalog.local.yaml": keeps("pool-c"),
    }),
    RUN,
  ),
  // T3 runs: the driver, the family a name implies, a configured pool's probe and family.
  run(
    "a T3 run on flex through the Codex driver",
    host({ "ledger.jsonl": t3({ provider_driver: "codex" }) }),
  ),
  run(
    "a T3 run on flex through a driver named for Codex",
    host({ "ledger.jsonl": t3({ provider_driver: "acme-codex" }) }),
  ),
  run(
    "a T3 run on flex in a pool named for OpenAI",
    host({ "ledger.jsonl": t3({ provider: "acme-openai" }) }),
  ),
  run(
    "a T3 run on Auto in a pool no quirk names",
    host({ "ledger.jsonl": t3({ service_tier: "Auto" }) }),
  ),
  run(
    "a T3 run on flex in a pool ID Python does not take",
    host({ "ledger.jsonl": t3({ provider: "pool x" }) }),
  ),
  run(
    "a T3 run on flex in a Codex pool, whose driver comes before its family",
    host({
      "assets.yaml": pools("  - id: pool-c", "    probe: {kind: codex}"),
      "ledger.jsonl": t3({ provider: "pool-c" }),
      "catalog.local.yaml": keeps("openai"),
    }),
  ),
  run(
    "a T3 run on flex through an alias of a Codex pool",
    host({
      "assets.yaml": pools("  - id: pool-c", "    aliases: [alias-c]", "    probe: {kind: codex}"),
      "ledger.jsonl": t3({ provider: "alias-c" }),
    }),
  ),
  run(
    "a T3 run on flex in an avoided Codex pool",
    host({
      "assets.yaml": pools("  - id: pool-v", "    policy: avoid", "    probe: {kind: codex}"),
      "ledger.jsonl": t3({ provider: "pool-v" }),
    }),
  ),
  run(
    "a T3 run on flex in an avoided Antigravity pool that a local quirk keeps standard",
    host({
      "assets.yaml": pools("  - id: pool-g", "    policy: avoid", "    probe: {kind: antigravity}"),
      "ledger.jsonl": t3({ provider: "pool-g" }),
      "catalog.local.yaml": keeps("google", "flex"),
    }),
  ),
  run(
    "a T3 run on flex in a pool named for Claude that a local quirk keeps standard",
    host({
      "ledger.jsonl": t3({ provider: "acme-claude" }),
      "catalog.local.yaml": keeps("anthropic", "flex"),
    }),
  ),
  run(
    "a T3 run on flex in a pool of family OpenAI",
    host({
      "assets.yaml": pools("  - id: pool-f", '    family: " OpenAI "'),
      "ledger.jsonl": t3({ provider: "pool-f" }),
    }),
  ),
  run(
    "a T3 run on flex with a blank model",
    host({ "ledger.jsonl": t3({ provider_driver: "codex", model: "" }) }),
  ),
  run(
    "a T3 run on default with a model",
    host({ "ledger.jsonl": t3({ service_tier: "default", model: "m-x" }) }),
  ),
  // What the engine does not model, so it defers where Python may answer: the catalog's model
  // resolver, quirk keys outside the plain spelling, names Python lowers otherwise, a probe kind
  // that is not a string. Python's loader (`parse_assets_yaml`) reads every quirk key as a string,
  // so the key guard is only conservative: Python answers `action: none` on both key rows.
  defers(
    "a T3 run on flex with a model",
    host({ "ledger.jsonl": t3({ provider_driver: "codex", model: "m-x" }) }),
    RUN,
  ),
  defers(
    "a T3 run on flex with a requested model",
    host({ "ledger.jsonl": t3({ provider_driver: "codex", requested_model: "m-x" }) }),
    RUN,
  ),
  defers(
    "a quirk key on, which the engine does not model",
    host({ "ledger.jsonl": usage("flex"), "catalog.local.yaml": keeps("on") }),
    RUN,
  ),
  defers(
    "a quirk key ~, which the engine does not model",
    host({ "ledger.jsonl": usage("flex"), "catalog.local.yaml": keeps("~") }),
    RUN,
  ),
  defers(
    "a T3 run on Auto in a pool of a family that is not ASCII",
    host({
      "assets.yaml": pools("  - id: pool-n", '    family: "\u00d1"'),
      "ledger.jsonl": t3({ provider: "pool-n", service_tier: "Auto" }),
    }),
    RUN,
  ),
  defers(
    "a T3 run on Auto in a pool whose probe kind is a number",
    host({
      "assets.yaml": pools("  - id: pool-k", "    probe: {kind: 5}"),
      "ledger.jsonl": t3({ provider: "pool-k", service_tier: "Auto" }),
    }),
    RUN,
  ),
  defers(
    "a T3 run on flex beside a pool whose ID is not ASCII",
    host({
      "assets.yaml": pools("  - id: p\u00f6\u00f6l"),
      "ledger.jsonl": t3({ provider_driver: "codex" }),
    }),
    RUN,
  ),
  // The native pools' settings files. A tier spelled exactly as one of the triple answers before any
  // lookup, as a run's does, even where the lookup would defer.
  run(
    "a flex Codex tier",
    host(
      {},
      {
        files: { "codex-a/config.toml": 'service_tier = "flex"\n' },
        vars: { CODEX_HOME: "codex-a" },
      },
    ),
  ),
  run(
    "a Flex Codex tier in single quotes",
    host({ ".codex/config.toml": "service_tier = 'Flex'\n" }),
  ),
  run(
    "a default Codex tier beside the quirk key 1pool",
    host({
      ".codex/config.toml": `service_tier = "default"\n`,
      "catalog.local.yaml": keeps("1pool"),
    }),
  ),
  run(
    "a standard Codex tier beside the quirk key codex@work",
    host({
      ".codex/config.toml": `service_tier = 'standard'\n`,
      "catalog.local.yaml": keeps("codex@work"),
    }),
  ),
  run(
    "an auto Codex tier beside the quirk key on",
    host({ ".codex/config.toml": `service_tier = "auto"\n`, "catalog.local.yaml": keeps("on") }),
  ),
  run(
    "a default Codex tier beside a pool whose ID is not ASCII",
    host({
      ".codex/config.toml": `service_tier = 'default'\n`,
      "assets.yaml": pools("  - id: p\u00f6\u00f6l"),
    }),
  ),
  run(
    "a standard Codex tier beside a pool whose ID is not ASCII",
    host({
      ".codex/config.toml": `service_tier = "standard"\n`,
      "assets.yaml": pools("  - id: p\u00f6\u00f6l"),
    }),
  ),
  run(
    "an auto Codex tier beside a pool whose ID is not ASCII",
    host({
      ".codex/config.toml": `service_tier = 'auto'\n`,
      "assets.yaml": pools("  - id: p\u00f6\u00f6l"),
    }),
  ),
  defers(
    "a fast Codex tier in single quotes",
    host({ ".codex/config.toml": "service_tier = 'fast'\n" }),
    SETTINGS,
  ),
  defers(
    "a flex Codex tier once a local quirk drops it",
    host({ ".codex/config.toml": 'service_tier = "flex"\n', "catalog.local.yaml": keeps("codex") }),
    SETTINGS,
  ),
  defers(
    "a flex Codex tier in a pool whose quirk drops it",
    host(
      {
        "assets.yaml": pools("  - id: pool-a", "    probe: {kind: codex, codex_home: codex-a}"),
        "catalog.local.yaml": keeps("pool-a"),
      },
      { files: { "codex-a/config.toml": 'service_tier = "flex"\n' } },
    ),
    SETTINGS,
  ),
];

await runCases(cases);
