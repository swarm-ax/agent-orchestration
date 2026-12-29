import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { close, ledger, pick, row } from "./builders.process.test.ts";
import { c, checkCli, d, fifo, runCases, rx, type Case } from "./harness.process.test.ts";

/*
 * Route                               Answer                       Forbidden effects
 * Fast with catalog/overlay value     Append the effective rate     Probe calls or quota writes
 * Provider alias, pool or backend     Use the first valid value     Family-based pricing
 * Complete with a stored multiplier   Copy the original number      Repricing from current state
 * Complete with explicit tier         Price the requested tier      Copying the previous rate
 * Legacy fast without multiplier      Resolve the current value     Assuming a fixed multiplier
 * Unsupported catalog/pool/row        Defer with original arguments Lock creation or ledger writes
 */
const fast = ["--service-tier", "fast"];
const fromCatalog = [...fast, "--catalog", "rates.yaml"];
const rates = `models: []
quirks:
  codex: {fast_quota_multiplier: 2.5}
  pool-a: {fast_quota_multiplier: 3.0}
  alias-a: {fast_quota_multiplier: 4}
  invalid: {fast_quota_multiplier: true}
`;
const assets = `providers:
  - id: pool-a
    aliases: [alias-a, invalid, plain-a]
    probe: {kind: codex}
  - id: pool-b
    probe: {kind: codex}
`;
const settings = { work: { "rates.yaml": rates }, home: { "assets.yaml": assets } };

const cases: Case[] = [
  c("a codex select records its catalog fast multiplier", [pick({ provider: "codex" }, ...fast)], {
    has: rx`"service_tier":"fast","quota_multiplier":2\.5`,
  }),
  c(
    "a complete inherits fast and its multiplier",
    [pick({ provider: "codex" }, ...fast), close()],
    {
      has: rx`"event":"complete"[^\n]*"service_tier":"fast","quota_multiplier":2\.5`,
    },
  ),
  c(
    "a complete can override fast with default",
    [pick({ provider: "codex" }, ...fast), close({}, "--service-tier", "default")],
    {
      has: rx`"event":"complete"[^\n]*"service_tier":"default","quota_multiplier":1`,
    },
  ),
  c(
    "local catalog pricing supersedes the bundled multiplier",
    [pick({ provider: "codex" }, ...fast)],
    {
      home: { "catalog.local.yaml": "quirks:\n  codex:\n    fast_quota_multiplier: 3\n" },
      has: rx`"service_tier":"fast","quota_multiplier":3[,}]`,
    },
  ),
  ...["alias-a", "pool-a", "plain-a", "invalid", "pool-b"].map((provider) =>
    c(
      `fast resolves the provider, pool and probe in order for ${provider}`,
      [pick({ provider }, ...fromCatalog)],
      settings,
    ),
  ),
  c(
    "the calling harness resolves a scoped provider alias",
    [pick({ provider: "shared" }, ...fromCatalog)],
    {
      ...settings,
      home: {
        "assets.yaml": `providers:
  - id: pool-a
    aliases: {cli: shared}
  - id: pool-b
    aliases: {other: shared}
    probe: {kind: codex}
`,
      },
      env: () => ({ AGENT_ORCHESTRATION_HARNESS: "cli" }),
      has: rx`"quota_multiplier":3\.0[,}]`,
    },
  ),
  c(
    "the effective provider outranks the selected provider",
    [pick({ provider: "pool-b" }, ...fromCatalog, "--effective", "alias-a:gpt@low")],
    { ...settings, has: rx`"quota_multiplier":4[,}]` },
  ),
  c(
    "an inherited rate survives both a provider and catalog change",
    [
      pick({ provider: "pool-a" }, ...fromCatalog),
      ({ work }) => {
        writeFileSync(join(work, "rates.yaml"), rates.replace("3.0", "5").replace("2.5", "6"));
        return close({ provider: "pool-b" }, "--catalog", "rates.yaml");
      },
    ],
    { ...settings, has: rx`"event":"complete"[^\n]*"quota_multiplier":3\.0` },
  ),
  c(
    "an explicit fast tier reprices a completion",
    [pick({ provider: "pool-a" }, ...fromCatalog), close({ provider: "pool-b" }, ...fromCatalog)],
    { ...settings, has: rx`"event":"complete"[^\n]*"quota_multiplier":2\.5` },
  ),
  c(
    "a legacy fast selection with null keeps null",
    [close()],
    ledger(row({ service_tier: "fast", provider: "codex", quota_multiplier: null })),
  ),
  c(
    "a legacy fast selection without a multiplier is priced",
    [close()],
    ledger(row({ service_tier: "fast", provider: "codex", quota_multiplier: undefined })),
  ),
  d("an unmodelled fast provider defers untouched", [pick({ provider: "elsewhere" }, ...fast)]),
  d("an unmodelled probe defers untouched", [pick({ provider: "pool-a" }, ...fromCatalog)], {
    ...settings,
    home: { "assets.yaml": "providers: [{id: pool-a, probe: {kind: [codex]}}]\n" },
  }),
  d(
    "an unmodelled inherited multiplier defers untouched",
    [close()],
    ledger(row({ service_tier: "fast", provider: "codex", quota_multiplier: { value: 2.5 } })),
  ),
  d(
    "an unreadable catalog defers before opening the write lock",
    [pick({ provider: "codex" }, ...fromCatalog)],
    { setup: (box) => fifo(join(box.work, "rates.yaml")) },
  ),
  d("a missing ledger directory defers without creating it", [
    pick({ provider: "codex" }, ...fast, "--ledger", "new/ledger.jsonl"),
  ]),
];
await runCases(cases);

await checkCli(
  c(
    "fast log prices an effective provider through the CLI",
    [pick({ provider: "pool-b" }, ...fromCatalog, "--effective", "plain-a:gpt@low")],
    settings,
  ),
);
