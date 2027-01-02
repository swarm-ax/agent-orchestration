// The tab is inside a YAML comment. checkedAssets rejects the source, assetsDocument reads it,
// and Python ignores the comment. Supply no item or run ID so selection needs no receipt or lock.
import type { TwinCase } from "../case-runner.ts";

const now = "2026-01-01T02:00:00+00:00";
const past = "2026-01-01T01:00:00+00:00";
const future = "2026-01-01T05:00:00+00:00";
const assetsPath = "home/.config/agent-orchestration/assets.yaml";
const localPath = "home/.config/agent-orchestration/catalog.local.yaml";
const localCatalog = [
  "models:",
  "  - id: fixture-model",
  "    name: Fixture Model",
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
  uncommentedRoute: "full" | "restricted-fallback" = "full",
): TwinCase[] {
  return Object.entries(fixtures).flatMap(([key, values]) =>
    Object.entries(values).flatMap(([name, value], index) => {
      const row = select(`${scope}.${key} ${name}`, document(key, value));
      const directExpected: TwinCase["expected"] =
        key === "manual_reset"
          ? { exit: 1, reason: "a provider cap or manual reset needs Python" }
          : row.expected;
      return index === 0 ? routeVariants(row, uncommentedRoute, directExpected) : [row];
    }),
  );
}

// A representative value for every field enters each route with and without a local catalog.
function routeVariants(
  row: TwinCase,
  uncommentedRoute: "full" | "restricted-fallback" = "full",
  directExpected: TwinCase["expected"] = row.expected,
): TwinCase[] {
  const assets = row.files?.[assetsPath] ?? "";
  return ["restricted", uncommentedRoute, "direct"].flatMap((route) =>
    [false, true].map((local) => ({
      ...row,
      name:
        route === "restricted" && !local
          ? row.name
          : `${row.name} (${route}, ${local ? "with" : "without"} local catalog)`,
      expected: route === "direct" ? directExpected : row.expected,
      argv:
        route === "direct"
          ? [...row.argv, "--exclude-provider", "codex", "--exclude-provider", "claude"]
          : row.argv,
      files: {
        ...row.files,
        [assetsPath]: route === "restricted" ? assets : assets.slice(assets.indexOf("\n") + 1),
        ...(local ? { [localPath]: localCatalog } : {}),
      },
    })),
  );
}

function pool(key: string, value: string, status = "ok"): string {
  return `providers:\n  - {id: codex, status: ${status}, ${key}: ${value}}\n  - {id: claude, status: ok}`;
}

const note = { text: "fixture", number: "42", map: "{summary: fixture}", null: "null" };

// Slice 2: provider and group identity, provider configuration and the root providers container.
export const cases = [
  ...routeVariants(select("closed-reader control", providers)),
  // root.providers
  ...fields(
    "root",
    {
      providers: {
        empty: "[]",
        null: "null",
      },
    },
    (key, value) => `${key}: ${value}`,
  ),
  ...routeVariants(
    select("root.providers editor placeholder", "providers: {}"),
    "restricted-fallback",
    { exit: 1, reason: "providers is not a list" },
  ),
  select("root.providers nonempty map", "providers: {id: codex}", {
    exit: 1,
    reason: "assets shape",
  }),
  select("root.providers scalar instead of list", "providers: fixture", {
    exit: 1,
    reason: "assets shape",
  }),
  select("root.providers invalid list entries", "providers: [42, {id: codex, status: ok}, false]", {
    exit: 1,
    reason: "assets shape",
  }),

  // provider identity and configuration (full route hits checkedAssets directly)
  ...fields(
    "provider",
    {
      aliases: {
        valid: "[sample-account]",
        empty: "[]",
      },
      effort_key: {
        valid: "reasoning",
        blank: '""',
        number: "42",
        map: "{name: reasoning}",
        list: "[reasoning]",
        null: "null",
      },
      groups: {
        valid: "[{name: primary, models: [gpt-6-2-sol]}]",
        "implicit model": "[{name: gpt-6-2-sol}]",
        "missing name": "[{models: [gpt-6-2-sol]}]",
        "empty name": '[{name: "", models: [gpt-6-2-sol]}]',
        "dict name": "[{name: {a: 1}, models: [gpt-6-2-sol]}]",
        "unreadable list": "{name: primary}",
        "unreadable member": "[42]",
        "unreadable models": "[{name: primary, models: fixture}]",
        "unreadable model member": "[{name: primary, models: [42]}]",
        "unhashable model member": "[{name: primary, models: [{a: 1}]}]",
        empty: "[]",
        null: "null",
      },
      manual_reset: {
        disabled: "false",
        null: "null",
        "non-boolean": "fixture",
        map: "{a: 1}",
      },
      plan: note,
      policy_note: note,
      probe: {
        valid: "{kind: codex}",
        "codex home spelling": "{kind: codex, codex_home: /fixture/profile}",
        "antigravity home": "{kind: antigravity, home: /fixture/profile}",
        "unknown kind": "{kind: fixture}",
        "dict kind": "{kind: {a: 1}}",
        "non-mapping": "[fixture]",
        "empty key": '{"": fixture}',
        null: "null",
      },
      resets: {
        cadence: "weekly",
        expired: `"${past}"`,
        future: `"${future}"`,
        "date only": "2026-01-01",
        "local time": "2026-01-01T01:00:00",
        "invalid date": "2026-02-31",
        "unreadable time": "fixture",
        null: "null",
      },
    },
    pool,
  ),
  // Pre-existing downstream defers outside the shared-table scope (matches Python when routed).
  select("provider.aliases scoped scalar", pool("aliases", "{fixture: sample-account}"), {
    exit: 1,
    reason: "assets shape",
  }),
  select("provider.aliases scoped list", pool("aliases", "{fixture: [sample-account]}"), {
    exit: 1,
    reason: "assets shape",
  }),
  select("provider.aliases collides with another ID", pool("aliases", "[claude]"), {
    exit: 1,
    reason: "an ambiguous provider alias",
  }),
  select("provider.aliases empty map", pool("aliases", "{}"), {
    exit: 1,
    reason: "assets shape",
  }),
  select("provider.resets non-scalar", pool("resets", "[fixture]"), {
    exit: 1,
    reason: "a reset that is not text",
  }),
  select(
    "provider.manual_reset enabled (restricted, without local catalog)",
    pool("manual_reset", "true"),
  ),
  {
    ...select(
      "provider.manual_reset enabled (full, without local catalog)",
      pool("manual_reset", "true"),
    ),
    files: { [assetsPath]: `version: 1\n${pool("manual_reset", "true")}\n` },
  },
  select(
    "provider.manual_reset enabled (direct, without local catalog)",
    pool("manual_reset", "true"),
    { exit: 1, reason: "a provider cap or manual reset needs Python" },
    ["--exclude-provider", "codex", "--exclude-provider", "claude"],
  ),
  // Invalid provider.aliases shapes defer to Python for its exact diagnostic.
  select("provider.aliases top-level scalar", pool("aliases", "sample-account"), {
    exit: 1,
    reason: "assets shape",
  }),
  select("provider.aliases bad list members", pool("aliases", '[42, "bad alias"]'), {
    exit: 1,
    reason: "assets shape",
  }),
  select("provider.aliases invalid scope", pool("aliases", '{"bad scope": [sample-account]}'), {
    exit: 1,
    reason: "assets shape",
  }),
  select("provider.aliases empty scope key", pool("aliases", '{"": [sample-account]}'), {
    exit: 1,
    reason: "assets shape",
  }),
  select("provider.aliases bad scoped value", pool("aliases", "{fixture: 42}"), {
    exit: 1,
    reason: "assets shape",
  }),
  select("provider.aliases bad scoped member", pool("aliases", "{fixture: [42]}"), {
    exit: 1,
    reason: "assets shape",
  }),
  select("provider.aliases unhashable list member", pool("aliases", "[{a: 1}]"), {
    exit: 1,
    reason: "assets shape",
  }),
  select("provider.aliases null", pool("aliases", "null"), {
    exit: 1,
    reason: "assets shape",
  }),
  // Invalid group choice values and unknown group keys defer to Python.
  select(
    "provider.groups invalid group policy",
    pool("groups", "[{name: primary, policy: fixture}]"),
    { exit: 1, reason: "assets shape" },
  ),
  select("provider.groups dict policy", pool("groups", "[{name: primary, policy: {a: 1}}]"), {
    exit: 1,
    reason: "assets shape",
  }),
  select(
    "provider.groups invalid group status",
    pool("groups", "[{name: primary, status: fixture}]"),
    { exit: 1, reason: "assets shape" },
  ),
  select("provider.groups list status", pool("groups", "[{name: primary, status: [ok]}]"), {
    exit: 1,
    reason: "assets shape",
  }),
  select(
    "provider.groups two choice errors",
    pool("groups", "[{name: primary, policy: fixture, status: fixture}]"),
    { exit: 1, reason: "assets shape" },
  ),
  select(
    "provider.groups unknown key",
    pool("groups", "[{name: primary, models: [gpt-6-2-sol], unmodelled: true}]"),
    { exit: 1, reason: "assets shape" },
  ),
  // Invalid probe.home values defer to Python.
  select(
    "provider.probe codex legacy home",
    pool("probe", "{kind: codex, home: /fixture/profile}"),
    { exit: 1, reason: "assets shape" },
  ),
  select("provider.probe antigravity blank home", pool("probe", '{kind: antigravity, home: ""}'), {
    exit: 1,
    reason: "assets shape",
  }),
  select(
    "provider.probe antigravity non-string home",
    pool("probe", "{kind: antigravity, home: 42}"),
    { exit: 1, reason: "assets shape" },
  ),
  select(
    "provider.probe home on other kind",
    pool("probe", "{kind: claude, home: /fixture/profile}"),
    { exit: 1, reason: "assets shape" },
  ),
  // Behavioral checks.
  select(
    "provider.aliases changes the discovered spelling",
    pool("aliases", "[sample-account]"),
    "answer",
    [],
    `sample-account:gpt-6-2-sol,${claude}`,
  ),
  select(
    "provider.manual_reset selected exhausted pool",
    pool("manual_reset", "true", "exhausted"),
    { exit: 1, reason: "a manual reset may be offered" },
    [],
    codex,
  ),
  // F1: exhausted group names match Python's `name or "group"` or defer non-string values.
  select(
    "provider.groups exhausted omitted name",
    pool("groups", "[{models: [gpt-6-2-sol], status: exhausted}]"),
  ),
  select(
    "provider.groups exhausted empty name",
    pool("groups", '[{name: "", models: [gpt-6-2-sol], status: exhausted}]'),
  ),
  select(
    "provider.groups exhausted null name",
    pool("groups", "[{name: null, models: [gpt-6-2-sol], status: exhausted}]"),
  ),
  select(
    "provider.groups exhausted false name",
    pool("groups", "[{name: false, models: [gpt-6-2-sol], status: exhausted}]"),
  ),
  select(
    "provider.groups exhausted unsafe positive int name",
    pool("groups", "[{name: 9007199254740993, models: [gpt-6-2-sol], status: exhausted}]"),
    { exit: 1, reason: "assets text form" },
  ),
  select(
    "provider.groups exhausted unsafe negative int name",
    pool("groups", "[{name: -9007199254740993, models: [gpt-6-2-sol], status: exhausted}]"),
    { exit: 1, reason: "assets text form" },
  ),
  select(
    "provider.groups exhausted empty map name",
    pool("groups", "[{name: {}, models: [gpt-6-2-sol], status: exhausted}]"),
    { exit: 1, reason: "a group name that needs Python" },
  ),
  select(
    "provider.groups exhausted empty list name",
    pool("groups", "[{name: [], models: [gpt-6-2-sol], status: exhausted}]"),
    { exit: 1, reason: "a group name that needs Python" },
  ),
  select(
    "provider.groups exhausted map name",
    pool("groups", "[{name: {x: [1]}, models: [gpt-6-2-sol], status: exhausted}]"),
    { exit: 1, reason: "a group name that needs Python" },
  ),
  select(
    "provider.groups exhausted list name",
    pool("groups", "[{name: [1], models: [gpt-6-2-sol], status: exhausted}]"),
    { exit: 1, reason: "a group name that needs Python" },
  ),
] satisfies readonly TwinCase[];
