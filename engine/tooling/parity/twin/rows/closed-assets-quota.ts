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
  "    family: fixture-family",
  "    cost: cheap",
  "    rating: rated",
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
): TwinCase[] {
  return Object.entries(fixtures).flatMap(([key, values]) =>
    Object.entries(values).flatMap(([name, value], index) => {
      const row = select(`${scope}.${key} ${name}`, document(key, value));
      return index === 0 ? routeVariants(row) : [row];
    }),
  );
}

// A representative value for every field enters each route with and without a local catalog.
function routeVariants(row: TwinCase): TwinCase[] {
  const assets = row.files?.[assetsPath] ?? "";
  return ["restricted", "full", "direct"].flatMap((route) =>
    [false, true].map((local) => ({
      ...row,
      name:
        route === "restricted" && !local
          ? row.name
          : `${row.name} (${route}, ${local ? "with" : "without"} local catalog)`,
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

function group(key: string, value: string, status = "ok"): string {
  return pool(
    "groups",
    `[{name: primary, models: [gpt-6-2-sol], status: ${status}, ${key}: ${value}}]`,
  );
}

const dates = {
  expired: `"${past}"`,
  future: `"${future}"`,
  "date only": "2026-01-01",
  "UTC suffix": "2026-01-01T01:00:00Z",
  "local time": "2026-01-01T01:00:00",
  "invalid date": "2026-02-31",
  "unreadable time": "fixture",
  "non-scalar": "[fixture]",
  null: "null",
};
const percentage = {
  numeric: "17.5",
  zero: "0",
  full: "100",
  negative: "-1",
  "above range": "101",
  "numeric text": '"17.5"',
  "unreadable text": "fixture",
  boolean: "true",
  list: "[17]",
  null: "null",
};
const window = { duration: "5h", cadence: "weekly", number: "5", list: "[5h]", null: "null" };
const windows = {
  sample: `[{window: 5h, status: low, used_percent: 81, resets_at: "${future}"}]`,
  "informational reading":
    "[{window: 5h, status: exhausted, used_percent: 100, informational: true}]",
  empty: "[]",
  "non-list": "{window: 5h}",
  "non-mapping member": "[fixture]",
  "unreadable sample": "[{used_percent: fixture, resets_at: fixture}]",
  null: "null",
};
const flags = { enabled: "true", disabled: "false", null: "null" };
const note = { text: "fixture", number: "42", map: "{summary: fixture}", null: "null" };
// Queries can answer using their original readings. An unknown window member or
// marker defers in the vetoed engine before any writes or forge calls. The direct
// refusal has no item, ledger, or receipt and never acquires an item write lock.
export const cases = [
  ...routeVariants(select("closed-reader control", providers)),
  select("unknown root key", `${providers}\nunmodelled: true`, { exit: 1, reason: "assets shape" }),
  select("unknown window member", pool("windows", "[{window: 5h, unmodelled: true}]"), {
    exit: 1,
    reason: "assets shape",
  }),
  // Slice 1: quota readings and windows shared by providers and groups.
  ...fields(
    "provider",
    {
      status_note: note,
      unparsed: { enabled: "true", disabled: "false" },
      used_percent: percentage,
      window,
      windows,
    },
    pool,
  ),
  ...fields("provider", { exhausted_until: dates, resets_at: dates }, (key, value) =>
    pool(key, value, "exhausted"),
  ),

  ...fields(
    "group",
    {
      exhausted_models: {
        active: `{gpt-6-2-sol: "${future}"}`,
        expired: `{gpt-6-2-sol: "${past}"}`,
        "date only": "{gpt-6-2-sol: 2026-01-01}",
        "invalid time": "{gpt-6-2-sol: fixture}",
        "null time": "{gpt-6-2-sol: null}",
        "non-map": "[fixture]",
        "empty map": "{}",
        null: "null",
      },
      status_note: note,
      unparsed: { enabled: "true", disabled: "false" },
      unprobed: { ...flags, "truthy non-boolean": "fixture" },
      used_percent: percentage,
      window,
      windows,
    },
    group,
  ),
  ...fields("group", { exhausted_until: dates, resets_at: dates }, (key, value) =>
    group(key, value, "exhausted"),
  ),

  select("provider.resets_at cadence", pool("resets_at", "5h", "exhausted")),
  select("group.resets_at cadence", group("resets_at", "5h", "exhausted")),
  select("provider.unparsed unmodelled value", pool("unparsed", "fixture", "exhausted"), {
    exit: 1,
    reason: "assets shape",
  }),
  select("group.unparsed unmodelled value", group("unparsed", "fixture", "exhausted"), {
    exit: 1,
    reason: "assets shape",
  }),
] satisfies readonly TwinCase[];
