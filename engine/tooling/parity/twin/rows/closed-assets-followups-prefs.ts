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

// Namespace shape is tolerant in select. Nested values are read only by their consumers.
const namespace = (valid: string, invalidLeaf: string): Values => ({
  valid,
  "invalid leaf": invalidLeaf,
  "non-mapping": "[fixture]",
  null: "null",
});

// Slice 3: follow-ups and the nine preferences outside approvals.
export const cases = [
  ...routeVariants(select("closed-reader control", providers)),
  // Negative controls: unmodelled keys, mixed valid/invalid shapes, and non-iterable direct followups defer.
  select("unknown root key", `${providers}\nunmodelled: true`, {
    exit: 1,
    reason: "assets shape",
  }),
  select("unknown preference key", preference("unmodelled", "true"), {
    exit: 1,
    reason: "assets shape",
  }),
  select("dotted preference key", `${providers}\npreferences:\n  "board.stale_hours": 12`, {
    exit: 1,
    reason: "assets shape",
  }),
  select(
    "preferences mixed valid and unknown",
    `${providers}\npreferences:\n  board: {stale_hours: 12}\n  unmodelled: true`,
    { exit: 1, reason: "assets shape" },
  ),
  select(
    "root.followups truthy integer (direct)",
    `${providers}\nfollowups: 42`,
    {
      exit: 1,
      reason: "assets shape",
    },
    ["--exclude-provider", "codex", "--exclude-provider", "claude"],
  ),
  select(
    "root.followups boolean true (direct)",
    `${providers}\nfollowups: true`,
    {
      exit: 1,
      reason: "assets shape",
    },
    ["--exclude-provider", "codex", "--exclude-provider", "claude"],
  ),
  select(
    "root.followups undated entry defers before observation writes",
    `${providers}\nfollowups: [{kind: resume, ref: sample-item, needs: T2}]`,
    { exit: 1, reason: "an undated follow-up would be written" },
    ["--exclude-provider", "never-offered"],
  ),
  {
    ...select(
      "root.followups undated tracked reviewer defers before observation write",
      `${providers}\nfollowups: [{kind: resume, ref: sample-item, needs: T2}]`,
      { exit: 1, reason: "an undated follow-up would be written" },
      ["--implementer", claude, "--ref", "sample-item"],
    ),
    files: {
      [assetsPath]: `version: 1\n${providers}\nfollowups: [{kind: resume, ref: sample-item, needs: T2}]\n`,
    },
  },
  select(
    "root.followups mixed dated and undated defers before observation writes",
    `${providers}\nfollowups: [{kind: resume, ref: a, needs: T2, after: "${future}"}, {kind: resume, ref: b, needs: T2}]`,
    { exit: 1, reason: "an undated follow-up would be written" },
  ),
  select(
    "root.followups undated entry (direct)",
    `${providers}\nfollowups: [{kind: resume, ref: sample-item, needs: T2}]`,
    "answer",
    ["--exclude-provider", "codex", "--exclude-provider", "claude"],
  ),
  ...["restricted", "full"].flatMap((route) =>
    [false, true].map((local) => {
      const assets = `${providers}\nfollowups: [{kind: resume, ref: old, needs: T2, recorded_at: "2025-12-01T00:00:00Z"}]`;
      return {
        ...select(
          `root.followups stale entry (${route}, ${local ? "with" : "without"} local catalog)`,
          assets,
          "answer",
        ),
        files: {
          [assetsPath]: `${route === "restricted" ? "#\tExercise the closed reader.\n" : ""}version: 1\n${assets}\n`,
          ...(local ? { [localPath]: localCatalog } : {}),
        },
      };
    }),
  ),
  ...[false, true].map((local) => ({
    ...select(
      `root.followups stale entry (direct, ${local ? "with" : "without"} local catalog)`,
      `${providers}\nfollowups: [{kind: resume, ref: old, needs: T2, recorded_at: "2025-12-01T00:00:00Z"}]`,
      "answer",
      ["--exclude-provider", "codex", "--exclude-provider", "claude"],
    ),
    files: {
      [assetsPath]: `version: 1\n${providers}\nfollowups: [{kind: resume, ref: old, needs: T2, recorded_at: "2025-12-01T00:00:00Z"}]\n`,
      ...(local ? { [localPath]: localCatalog } : {}),
    },
  })),
  select(
    "root.followups stale + undated entry (direct)",
    `${providers}\nfollowups: [{kind: resume, ref: a, needs: T2, recorded_at: "2025-12-01T00:00:00Z"}, {kind: resume, ref: b, needs: T2}]`,
    "answer",
    ["--exclude-provider", "codex", "--exclude-provider", "claude"],
  ),
  select(
    "root.followups two stale entries (direct)",
    `${providers}\nfollowups: [{kind: resume, ref: a, needs: T2, recorded_at: "2025-12-01T00:00:00Z"}, {kind: resume, ref: b, needs: T2, recorded_at: "2025-12-02T00:00:00Z"}]`,
    "answer",
    ["--exclude-provider", "codex", "--exclude-provider", "claude"],
  ),
  ...["{bad: true}", "[bad]"].flatMap((badKind) =>
    ["restricted", "full"].flatMap((route) =>
      [false, true].map((local) => {
        const assets = `${providers}\nfollowups: [{kind: ${badKind}, ref: sample-item, needs: T2, seen_at: "2026-01-01T00:00:00Z"}]`;
        return {
          ...select(
            `root.followups unhashable kind ${badKind} (${route}, ${local ? "with" : "without"} local catalog)`,
            assets,
            { exit: 1, reason: "follow-ups: unhashable follow-up kind" },
          ),
          files: {
            [assetsPath]: `${route === "restricted" ? "#\tExercise the closed reader.\n" : ""}version: 1\n${assets}\n`,
            ...(local ? { [localPath]: localCatalog } : {}),
          },
        };
      }),
    ),
  ),
  select(
    "root.followups unhashable map kind with future after",
    `${providers}\nfollowups: [{kind: {bad: true}, ref: sample-item, needs: T2, after: "2026-01-01T05:00:00Z"}]`,
    { exit: 1, reason: "follow-ups: unhashable follow-up kind" },
  ),
  select(
    "root.followups unhashable map kind (direct)",
    `${providers}\nfollowups: [{kind: {bad: true}, ref: sample-item, needs: T2, seen_at: "2026-01-01T00:00:00Z"}]`,
    "answer",
    ["--exclude-provider", "codex", "--exclude-provider", "claude"],
  ),
  select(
    "root.followups stale entry with unhashable map kind (direct)",
    `${providers}\nfollowups: [{kind: {bad: true}, ref: old, needs: T2, recorded_at: "2025-12-01T00:00:00Z"}]`,
    "answer",
    ["--exclude-provider", "codex", "--exclude-provider", "claude"],
  ),
  select(
    "root.followups scalar integer kind",
    `${providers}\nfollowups: [{kind: 7, ref: sample-item, needs: T2, seen_at: "2026-01-01T00:00:00Z"}]`,
  ),
  select(
    "root.followups scalar boolean kind",
    `${providers}\nfollowups: [{kind: true, ref: sample-item, needs: T2, seen_at: "2026-01-01T00:00:00Z"}]`,
  ),
  select(
    "root.followups null kind",
    `${providers}\nfollowups: [{kind: null, ref: sample-item, needs: T2, seen_at: "2026-01-01T00:00:00Z"}]`,
  ),
  // F4: integers outside JS's safe range defer at YAML parse before rounding or merging keys.
  ...["restricted", "full", "direct"].map((route) => {
    const assets = `${providers}\nfollowups: [{kind: resume, ref: 9007199254740993, needs: T2, seen_at: "2026-01-01T00:00:00Z"}]`;
    return {
      ...select(
        `root.followups unsafe positive int ref (${route})`,
        assets,
        {
          exit: 1,
          reason: "assets text form",
        },
        route === "direct" ? ["--exclude-provider", "codex", "--exclude-provider", "claude"] : [],
      ),
      files: {
        [assetsPath]: `${route === "restricted" ? "#\tExercise the closed reader.\n" : ""}version: 1\n${assets}\n`,
      },
    };
  }),
  select(
    "root.followups unsafe negative int ref",
    `${providers}\nfollowups: [{kind: resume, ref: -9007199254740993, needs: T2, seen_at: "2026-01-01T00:00:00Z"}]`,
    { exit: 1, reason: "assets text form" },
  ),
  select(
    "root.followups two distinct unsafe int kinds",
    `${providers}\nfollowups: [{kind: 9007199254740992, ref: a, needs: T2, seen_at: "2026-01-01T00:00:00Z"}, {kind: 9007199254740993, ref: b, needs: T2, seen_at: "2026-01-01T00:00:00Z"}]`,
    { exit: 1, reason: "assets text form" },
  ),
  select(
    "root.followups unsafe int in needs",
    `${providers}\nfollowups: [{kind: resume, ref: a, needs: 9007199254740993, seen_at: "2026-01-01T00:00:00Z"}]`,
    { exit: 1, reason: "assets text form" },
  ),
  select(
    "root.followups unsafe int in thread",
    `${providers}\nfollowups: [{kind: resume, ref: a, needs: T2, thread: 9007199254740993, seen_at: "2026-01-01T00:00:00Z"}]`,
    { exit: 1, reason: "assets text form" },
  ),
  select(
    "root.followups max safe int ref and kind",
    `${providers}\nfollowups: [{kind: 9007199254740991, ref: -9007199254740991, needs: T2, seen_at: "2026-01-01T00:00:00Z"}]`,
  ),

  ...fields(
    "root",
    {
      followups: {
        empty: "[]",
        "dated future entry": `[{kind: resume, ref: sample-item, needs: T2, after: "${future}"}]`,
        "dated entry with non-mapping member": `[{kind: resume, ref: sample-item, needs: T2, after: "${future}"}, fixture]`,
        "non-bool on_recovery on dated entry": `[{kind: resume, ref: sample-item, needs: T2, after: "${future}", on_recovery: fixture}]`,
        "non-list map": "{kind: resume}",
        "non-list text": "fixture",
        "non-mapping member": "[fixture]",
        null: "null",
      },
      preferences: {
        empty: "{}",
        "not a mapping": "[fixture]",
        "scalar text": "fixture",
        number: "42",
        null: "null",
      },
    },
    (key, value) => `${providers}\n${key}: ${value}`,
  ),
  ...fields(
    "preferences",
    {
      board: {
        ...namespace("{stale_hours: 12}", "{stale_hours: fixture}"),
        "invalid state_prefixes": "{state_prefixes: fixture}",
      },
      exhausted_threshold: {
        valid: "97",
        float: "97.5",
        full: "100",
        zero: "0",
        negative: "-1",
        "above range": "101",
        text: "fixture",
        boolean: "true",
        null: "null",
      },
      fleet: namespace('{supervisor: "off"}', "{supervisor: fixture}"),
      ledger: {
        ...namespace("{index: false}", "{index: fixture}"),
        "repo_aliases cycle": "{repo_aliases: {a: b, b: a}}",
      },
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
] satisfies readonly TwinCase[];
