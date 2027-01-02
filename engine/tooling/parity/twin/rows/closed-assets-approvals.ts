// Slice 4 of #618: emergency and fast approvals and effective service tier.
// The tab is inside a YAML comment. checkedAssets rejects the source, assetsDocument reads it,
// and Python ignores the comment. Supply no item or run ID so selection needs no receipt or lock.
import type { TwinCase } from "../case-runner.ts";

const now = "2026-01-01T02:00:00+00:00";
const future = "2026-01-01T05:00:00+00:00";
const assetsPath = "home/.config/agent-orchestration/assets.yaml";
const localPath = "home/.config/agent-orchestration/catalog.local.yaml";
const localCatalog = [
  "models:",
  "  - id: fixture-model",
  "    family: fixture-family",
  "    cost: cheap",
  "    rating: rated",
  "    scores: {low: 51}",
  "",
].join("\n");
// A valid local catalog that passes checkedAssets so the (full, with local catalog) rows
// genuinely exercise the full reader rather than falling back to the restricted reader.
const fullLocalCatalog = [
  "models:",
  "  - id: fixture-model",
  "    name: Fixture model",
  "    family: fixture-family",
  "    cost: cheap",
  "    rating: estimated",
  "    scores: {low: 51}",
  "",
].join("\n");
const codex = "codex:gpt-6-2-sol";
const claude = "claude:claude-opus-5-5";
const providers = "providers:\n  - {id: codex, status: ok}\n  - {id: claude, status: ok}";

function select(
  name: string,
  assets: string,
  expected: TwinCase["expected"] = "answer",
  options: readonly string[] = [],
  available = `${codex},${claude}`,
): TwinCase {
  return {
    name,
    argv: [
      "select",
      "--available",
      available,
      "--complexity",
      "standard",
      "--risk",
      "low",
      "--now",
      now,
      ...options,
    ],
    expected,
    git: true,
    files: { [assetsPath]: `#\tExercise the closed reader.\nversion: 1\n${assets}\n` },
  };
}

type Values = Readonly<Record<string, string>>;

function fields(
  scope: string,
  fixtures: Readonly<Record<string, Values>>,
  document: (key: string, value: string) => string,
  expectedOf: (key: string, name: string) => TwinCase["expected"] = () => "answer",
): TwinCase[] {
  return Object.entries(fixtures).flatMap(([key, values]) =>
    Object.entries(values).flatMap(([name, value], index) => {
      const row = select(`${scope}.${key} ${name}`, document(key, value), expectedOf(key, name));
      return index === 0 ? routeVariants(row) : [row];
    }),
  );
}

// A representative value for every field enters each route with and without a local catalog.
// `restricted-fallback` omits the comment tab but uses `localCatalog` (missing `name`/`source`),
// which makes checkedAssets throw "the merged catalog needs Python's report" and fall back to the
// restricted reader. `full` with local catalog uses `fullLocalCatalog` so it stays in full.
function routeVariants(row: TwinCase): TwinCase[] {
  const assets = row.files?.[assetsPath] ?? "";
  const stripped = assets.slice(assets.indexOf("\n") + 1);
  const directArgv = [...row.argv, "--exclude-provider", "codex", "--exclude-provider", "claude"];
  const variant = (
    label: string,
    contents: string,
    catalog: string | undefined,
    argv = row.argv,
  ): TwinCase => ({
    ...row,
    name: label === "" ? row.name : `${row.name} (${label})`,
    argv,
    files: {
      ...row.files,
      [assetsPath]: contents,
      ...(catalog === undefined ? {} : { [localPath]: catalog }),
    },
  });
  return [
    variant("", assets, undefined),
    variant("restricted, with local catalog", assets, localCatalog),
    variant("full, without local catalog", stripped, undefined),
    variant("full, with local catalog", stripped, fullLocalCatalog),
    variant("restricted-fallback, with local catalog", stripped, localCatalog),
    variant("direct, without local catalog", stripped, undefined, directArgv),
    variant("direct, with local catalog", stripped, localCatalog, directArgv),
  ];
}

const preference = (key: string, value: string) => `${providers}\npreferences:\n  ${key}: ${value}`;

function pool(key: string, value: string, status = "ok"): string {
  return `providers:\n  - {id: codex, status: ${status}, ${key}: ${value}}\n  - {id: claude, status: ok}`;
}

const grants = {
  empty: "[]",
  "non-list": "{target: codex}",
  "non-string target": "[{target: 7}]",
  "missing target": "[{}]",
  "unknown field": "[{target: TARGET, surprise: true}]",
  "invalid timestamp": "[{target: TARGET, until: fixture}]",
  "timestamp without offset": "[{target: TARGET, until: 2026-01-01T05:00:00}]",
  "condition is not a mapping": "[{target: TARGET, when: fixture}]",
  "unknown condition": "[{target: TARGET, when: {surprise: true}}]",
  "condition is not a list": "[{target: TARGET, when: {role: implementer}}]",
  "empty condition list": "[{target: TARGET, when: {role: []}}]",
  "invalid condition member": "[{target: TARGET, when: {role: [fixture]}}]",
  "invalid headroom": "[{target: TARGET, when: {min_headroom: 101}}]",
  "context does not match": "[{target: TARGET, when: {role: [reviewer]}}]",
  "valid next-reset without binding": "[{target: TARGET, until: next-reset}]",
  "binding is not a reading list": "[{target: TARGET, until: next-reset, bound: {}}]",
  "invalid bound reading": "[{target: TARGET, until: next-reset, bound: [{}]}]",
  "invalid backstop": "[{target: TARGET, until: next-reset, backstop: fixture}]",
};
function targets(target: string): Values {
  return Object.fromEntries(
    Object.entries(grants).map(([name, source]) => [name, source.replaceAll("TARGET", target)]),
  );
}

const EMERGENCY_PENDING = new Set([
  "invalid timestamp",
  "valid next-reset without binding",
  "binding is not a reading list",
  "invalid bound reading",
  "invalid backstop",
]);
const EMERGENCY_CONDITIONS = new Set([
  "condition is not a mapping",
  "unknown condition",
  "condition is not a list",
  "empty condition list",
  "invalid condition member",
  "invalid headroom",
  "context does not match",
]);
const FAST_PENDING = new Set([
  "invalid timestamp",
  "invalid headroom",
  "valid next-reset without binding",
  "binding is not a reading list",
  "invalid bound reading",
]);

function grantExpected(key: string, name: string): TwinCase["expected"] {
  if (name === "non-list") return { exit: 1, reason: "assets shape" };
  if (key === "approved_emergency") {
    if (EMERGENCY_PENDING.has(name)) return { exit: 1, reason: "a pending grant" };
    if (EMERGENCY_CONDITIONS.has(name)) return { exit: 1, reason: "a grant condition" };
    return "answer";
  }
  if (FAST_PENDING.has(name)) return { exit: 1, reason: "a pending grant" };
  if (name === "invalid backstop") return { exit: 1, reason: "ledger lines: a pending approval" };
  return "answer";
}

function tierExpected(_key: string, name: string): TwinCase["expected"] {
  return name === "invalid" || name === "list" || name === "null"
    ? { exit: 1, reason: "assets shape" }
    : "answer";
}

export const cases = [
  ...routeVariants(select("closed-reader control", providers)),
  select("unknown root key", `${providers}\nunmodelled: true`, { exit: 1, reason: "assets shape" }),
  ...fields(
    "preferences",
    {
      approved_emergency: {
        valid: "[gpt-6-2-sol@max]",
        ...targets("gpt-6-2-sol@max"),
        "unknown model": "[fixture]",
        "non-emergency effort": "[gpt-6-2-sol@high]",
      },
      approved_fast: {
        valid: "[codex]",
        ...targets("codex"),
        "invalid provider": '["bad provider"]',
        "invalid tier": "[{target: codex, tier: fixture}]",
      },
    },
    preference,
    grantExpected,
  ),
  ...fields(
    "provider",
    {
      service_tier: {
        default: "default",
        fast: "fast",
        conditional: "fast-when-approved",
        invalid: "fixture",
        list: "[fast]",
        null: "null",
      },
    },
    pool,
    tierExpected,
  ),
  // Direct mode with non-default valid and invalid service tiers.
  select("provider.service_tier fast (direct)", pool("service_tier", "fast"), "answer", [
    "--exclude-provider",
    "codex",
    "--exclude-provider",
    "claude",
  ]),
  select(
    "provider.service_tier conditional (direct)",
    pool("service_tier", "fast-when-approved"),
    "answer",
    ["--exclude-provider", "codex", "--exclude-provider", "claude"],
  ),
  select(
    "provider.service_tier invalid (direct)",
    pool("service_tier", "fixture"),
    { exit: 1, reason: "assets shape" },
    ["--exclude-provider", "codex", "--exclude-provider", "claude"],
  ),
  // The fast grant is consulted on an actual fast-eligible route.
  select(
    "preferences.approved_fast invalid tier used by selection",
    `${pool("service_tier", "fast-when-approved")}\npreferences: {approved_fast: [{target: codex, tier: fixture}]}`,
  ),
  select(
    "preferences.approved_fast eligible grant",
    `${pool("service_tier", "fast-when-approved")}\npreferences: {approved_fast: [codex]}`,
  ),
  // Dated future entries in restricted mode.
  select(
    "preferences.approved_emergency future dated entry",
    preference("approved_emergency", `[{target: gpt-6-2-sol@max, until: "${future}"}]`),
  ),
  select(
    "preferences.approved_fast future dated entry",
    `${pool("service_tier", "fast-when-approved")}\npreferences: {approved_fast: [{target: codex, until: "${future}"}]}`,
  ),
  // #3611 non-portable date negative controls in restricted mode: must defer before any effect.
  select(
    "preferences.approved_emergency non-portable space before offset",
    preference(
      "approved_emergency",
      '[{target: gpt-6-2-sol@max, until: "2026-01-01T05:00:00.123456 +00:00"}]',
    ),
    { exit: 1, reason: "approval deadline needs Python" },
  ),
  select(
    "preferences.approved_fast non-portable space before offset",
    `${pool("service_tier", "fast-when-approved")}\npreferences: {approved_fast: [{target: codex, until: "2026-01-01T05:00:00.123456 +00:00"}]}`,
    { exit: 1, reason: "approval deadline needs Python" },
  ),
] satisfies readonly TwinCase[];
