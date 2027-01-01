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

const preference = (key: string, value: string) => `${providers}\npreferences:\n  ${key}: ${value}`;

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
// Namespace shape is tolerant in select. Nested values are read only by their consumers.
const namespace = (valid: string, invalidLeaf: string): Values => ({
  valid,
  "invalid leaf": invalidLeaf,
  "non-mapping": "[fixture]",
  null: "null",
});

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

export const cases = [
  ...routeVariants(select("closed-reader control", providers)),
  {
    ...select("direct refusal over an unreadable repository policy", providers, "answer", [
      "--exclude-provider",
      "codex",
      "--exclude-provider",
      "claude",
    ]),
    files: {
      [assetsPath]: `version: 1\n${providers}\n`,
      "work/.agents/orchestration.md/fixture": "",
    },
  },
  {
    ...select(
      "model_efforts local catalog control",
      pool("model_efforts", "{fixture-model: [low]}"),
    ),
    files: {
      [assetsPath]: `#\tRestricted reader.\nversion: 1\n${pool("model_efforts", "{fixture-model: [low]}")}\n`,
      [localPath]: localCatalog,
    },
  },
  // An unknown field and known inputs that would need a separate effectful route.
  select("unknown root key", `${providers}\nunmodelled: true`, { exit: 1, reason: "assets shape" }),

  // Slice 1: quota readings and windows shared by providers and groups.
  ...fields(
    "provider",
    {
      status_note: note,
      unparsed: flags,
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
      unparsed: flags,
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

  select("provider.unparsed unmodelled value", pool("unparsed", "fixture", "exhausted"), {
    exit: 1,
    reason: "assets shape",
  }),
  select("group.unparsed unmodelled value", group("unparsed", "fixture", "exhausted"), {
    exit: 1,
    reason: "assets shape",
  }),

  // Slice 2: provider and group identity, provider configuration and the root providers container.
  ...fields(
    "root",
    {
      providers: {
        empty: "[]",
        "editor placeholder": "{}",
        null: "null",
        "nonempty map": "{id: codex}",
        "scalar instead of list": "fixture",
        "invalid list entries": "[42, {id: codex, status: ok}, false]",
      },
    },
    (key, value) => `${key}: ${value}`,
  ),

  ...fields(
    "provider",
    {
      aliases: {
        valid: "[sample-account]",
        "scoped scalar": "{fixture: sample-account}",
        "scoped list": "{fixture: [sample-account]}",
        "top-level scalar": "sample-account",
        "bad list members": '[42, "bad alias"]',
        "invalid scope": '{"bad scope": [sample-account]}',
        "bad scoped value": "{fixture: 42}",
        "bad scoped member": "{fixture: [42]}",
        "collides with another ID": "[claude]",
        empty: "[]",
        null: "null",
      },
      effort_key: {
        valid: "reasoning",
        blank: '""',
        number: "42",
        map: "{name: reasoning}",
        null: "null",
      },
      groups: {
        valid: "[{name: primary, models: [gpt-6-2-sol]}]",
        "implicit model": "[{name: gpt-6-2-sol}]",
        "missing name": "[{models: [gpt-6-2-sol]}]",
        "unreadable list": "{name: primary}",
        "unreadable member": "[42]",
        "unreadable models": "[{name: primary, models: fixture}]",
        "unreadable model member": "[{name: primary, models: [42]}]",
        "invalid group policy": "[{name: primary, policy: fixture}]",
        "invalid group status": "[{name: primary, status: fixture}]",
        "two choice errors": "[{name: primary, policy: fixture, status: fixture}]",
        empty: "[]",
        null: "null",
      },
      manual_reset: { ...flags, "non-boolean": "fixture" },
      plan: note,
      policy_note: note,
      probe: {
        valid: "{kind: codex}",
        "codex home spelling": "{kind: codex, codex_home: /fixture/profile}",
        "codex legacy home": "{kind: codex, home: /fixture/profile}",
        "antigravity home": "{kind: antigravity, home: /fixture/profile}",
        "antigravity blank home": '{kind: antigravity, home: ""}',
        "antigravity non-string home": "{kind: antigravity, home: 42}",
        "home on other kind": "{kind: claude, home: /fixture/profile}",
        "unknown kind": "{kind: fixture}",
        "non-mapping": "[fixture]",
        null: "null",
      },
      resets: { cadence: "weekly", ...dates },
    },
    pool,
  ),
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
    "answer",
    [],
    codex,
  ),

  // Slice 3: follow-ups and the nine preferences outside approvals.
  select(
    "root.followups undated entry defers before observation writes",
    `${providers}\nfollowups: [{kind: resume, ref: sample-item, needs: T2}]`,
    { exit: 1, reason: "an undated follow-up would be written" },
    ["--exclude-provider", "never-offered"],
  ),

  ...fields(
    "root",
    {
      followups: {
        empty: "[]",
        "dated future entry": `[{kind: resume, ref: sample-item, needs: T2, after: "${future}"}]`,
        "non-list map": "{kind: resume}",
        "non-list text": "fixture",
        "non-mapping member": "[fixture]",
        null: "null",
      },
      preferences: { empty: "{}", "not a mapping": "[fixture]", null: "null" },
    },
    (key, value) => `${providers}\n${key}: ${value}`,
  ),
  ...fields(
    "preferences",
    {
      board: namespace("{stale_hours: 12}", "{stale_hours: fixture}"),
      exhausted_threshold: {
        valid: "97",
        zero: "0",
        "above range": "101",
        text: "fixture",
        boolean: "true",
        null: "null",
      },
      fleet: namespace('{supervisor: "off"}', "{supervisor: fixture}"),
      ledger: namespace("{index: false}", "{index: fixture}"),
      new_conversations: {
        allow: "allow",
        ask: "ask",
        invalid: "fixture",
        map: "{mode: allow}",
        null: "null",
      },
      retro: namespace("{advise_on_item_done: false}", "{advise_on_item_done: fixture}"),
      supervision: namespace("{report_progress: always}", "{report_progress: fixture}"),
      tick: namespace("{interval_minutes: 35}", "{interval_minutes: 0}"),
      ui_fallback: {
        proceed: "proceed",
        defer: "defer",
        ask: "ask",
        invalid: "fixture",
        map: "{mode: ask}",
        null: "null",
      },
    },
    preference,
  ),

  // Slice 4: approval entries, applicability, and effective service tier.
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
] satisfies readonly TwinCase[];
