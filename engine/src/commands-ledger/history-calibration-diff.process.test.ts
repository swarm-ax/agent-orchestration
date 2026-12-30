import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { of, write } from "../outcomes/synthetic.test.ts";
import { pythonRegex } from "../parity/regex.ts";
import { runNodePorted } from "../slice-router/wire-node.ts";
import { runLedgerCommand } from "./entry.ts";

type Row = ReturnType<typeof of>;

const ORCH = new URL("../../../skills/agent-orchestration/scripts/orch.py", import.meta.url);
const NOW = "2026-12-10T00:00:00Z";
const LOCAL = `models:
  - id: model-a
    cost: flat
  - id: model-b
    cost: flat
`;

function turn(index: number, model = "model-a", outcome = "ok", day = "01"): Row[] {
  const fields = {
    ref: `item-${index}`,
    role: "implementer",
    provider: "pool-a",
    model,
    effort: "high",
    complexity: "standard",
    risk: "low",
  };
  return [
    of("select", `${day}T10:00:00`, fields),
    of("complete", `${day}T11:00:00`, { ...fields, outcome }),
  ];
}

function receipt(
  inverted = false,
  day = "01",
  reverse = false,
  provider = "pool-a",
  pacing = 0,
): Row {
  const candidates = [`${provider}:model-a@high`, `${provider}:model-b@high`];
  if (reverse) candidates.reverse();
  return of("select-receipt", `${day}T09:00:00`, {
    role: "implementer",
    complexity: "standard",
    risk: "low",
    candidates,
    rung: candidates[0],
    score_breakdown: Object.fromEntries(
      candidates.map((rung, i) => [
        rung,
        {
          calibration_replay: {
            hard: [0, inverted ? 1 - i : 0, 0, 0, 0, 0],
            tail: i,
            pacing,
            emergency: false,
          },
        },
      ]),
    ),
  });
}

const mixed = [
  ...turn(1),
  ...turn(2, "model-b", "failed"),
  ...turn(3, "model-a", "ok", "02"),
  ...turn(4, "módelo-模型", "failed", "03"),
];
const threshold = Array.from({ length: 5 }, (_, i) => turn(i, "model-a", "failed")).flat();
const report = ["--calibration"];
const check = [...report, "--check"];
type Case = {
  name: string;
  harness?: string;
  implicit?: boolean;
  rows?: Row[];
  flags?: string[];
  extra?: Record<string, string>;
  code?: number;
  defer?: string;
  match?: RegExp;
};

function decaying(count: number, age: number): Row[] {
  const us = Date.parse(NOW) * 1000 - age;
  const ts = new Date(Math.floor(us / 1000))
    .toISOString()
    .replace("Z", String(us % 1000).padStart(3, "0") + "Z");
  return Array.from({ length: count }, (_, i) =>
    turn(i, "model-a", "failed").map((row) => ({
      ...row,
      ts: row.event === "select" ? new Date(Math.floor(us / 1000) - 1000).toISOString() : ts,
    })),
  ).flat();
}

const precisionRows = ["high", "high", "low", "low", "low", "medium"].flatMap((risk, i) =>
  turn(i, "model-a", risk === "medium" ? "ok" : "failed").map((row) => ({
    ...row,
    risk,
    ts: row.event === "select" ? "2026-12-09T23:59:57.000000Z" : "2026-12-09T23:59:59.999961Z",
  })),
);

const cliff = decaying(7005, 0).map((row, i) => {
  if (row.event === "select") return row;
  return i < 10 ? { ...row, ts: "2026-12-09T23:59:59.999980Z" } : { ...row, outcome: "ok" };
});

function clockCases(): Case[] {
  const result: Case[] = [];
  const matrix: [string, number, Row[], boolean, string?][] = [
    ["C1", 30, decaying(7, 0), false],
    ["C2", 30, decaying(5, 0), true],
    ["C3", 50_000_000, precisionRows, true, "0.0000000000000005"],
    ["C4", 150_000_000, decaying(5, 0), true],
    ["C5", 8022, cliff, true, "0.0000000000000004440892098500848"],
    ["C6", 8022, decaying(7, 0), false],
    ["C7", 150_000_000, decaying(3, 0), false],
    ...[30, 50_000_000].map((days): [string, number, Row[], boolean, string] => [
      "C8",
      days,
      decaying(1, 0).map((row) => (row.event === "complete" ? { ...row, outcome: "ok" } : row)),
      true,
      "0.25",
    ]),
    ["C9", 150_000_000, decaying(5, 0), false],
  ];
  for (const [id, days, rows, defer, ok = "0.5"] of matrix) {
    for (const key of [
      "    calibration_half_life_days",
      "  select:\n    measured_cost:\n      window_days",
    ]) {
      const assets = `preferences:\n  selection:\n    calibration_unreviewed_ok_weight: ${ok}\n${key}: ${days}\n`;
      for (const flags of [report, check]) {
        for (const us of ["000", "001", "500", "999"]) {
          result.push({
            name: `clock ${id} ${days} ${key.trim().split(":")[0]} ${flags.join(" ")} +${us}us`,
            implicit: id !== "C9",
            rows,
            flags: [...flags, "--now", `2026-12-10T00:00:00.000${us}Z`],
            extra: { "assets.yaml": assets },
            ...(defer ? { defer: "calibration rounding boundary needs Python" } : {}),
            ...((id === "C3" || id === "C5") && us === "999"
              ? { match: pythonRegex("effort-evidence coverage: none") }
              : {}),
          });
        }
      }
    }
  }
  return result;
}

const versioned = (i: number, day: string, version: string) =>
  turn(i, "model-a", "ok", day).map((row) => ({ ...row, executed_model: `model-a-${version}` }));
const timeline = [
  ...versioned(1, "01", "20261001"),
  ...turn(2, "model-b", "failed", "02"),
  ...versioned(3, "03", "20261101"),
  ...turn(4, "model-a", "failed", "04"),
  of("revert", "04T10:00:00", { ref: "item-1" }),
  ...turn(5, "model-a", "ok", "05"),
];
function replayCases(): Case[] {
  const rows = [
    ...[1, 2, 3, 4].flatMap((i) => turn(i, "model-a", "failed")),
    ...[5, 6, 7, 8].flatMap((i) => turn(i, "model-b")),
  ];
  const cases: Case[] = [];
  for (const [name, provider, aliases, second] of [
    ["alias", "example", "[example]", "[]"],
    ["case", "POOL-A", "[]", "[]"],
    ["shared", "example", "[example]", "[example]"],
    ["collision", "POOL-B", "[example, POOL-B]", "[]"],
  ] as const) {
    const invalid = name === "shared" || name === "collision";
    cases.push({
      name: "receipt replay " + name,
      rows: [...rows, receipt(false, "02", false, provider)],
      extra: {
        "catalog.local.yaml": LOCAL,
        "assets.yaml": `preferences:
  selection:
    calibration_exclude: ['pool-a:model-a', 'pool-a:model-b']
providers:
  - id: pool-a
    aliases: ${aliases}
  - id: pool-b
    aliases: ${second}
`,
      },
      ...(invalid
        ? { code: 1, defer: "ambiguous provider alias", match: pythonRegex("fix provider aliases") }
        : { match: pythonRegex("flip rate: 0[.]0%") }),
    });
  }
  for (const [name, pacing, margin, scale] of [
    ["paced", 0.5, 5, 0.2],
    ["unpaced", 0, 0, 0.2],
    ["zero", 0.5, 0, 0.01],
    ["absent", 0.5, null, 0.01],
  ] as const)
    cases.push({
      name: "receipt replay " + name,
      rows: [...rows, receipt(false, "02", false, "pool-a", pacing)],
      extra: {
        "catalog.local.yaml": LOCAL,
        "assets.yaml": `preferences:
  selection:
    tie_margin: 4
    calibration_scale_per_pct: ${scale}
${margin === null ? "" : "  select:\n    tie_margin: " + margin}
`,
      },
    });
  cases.push({
    name: "receipt replay scoped ledger preferences",
    harness: "test",
    rows: turn(1).map((row) => (row.event === "select" ? { ...row, repo: "old" } : row)),
    extra: {
      "assets.yaml":
        "harnesses:\n  test:\n    preferences:\n      ledger:\n        repo_aliases: {old: orchard}\n",
    },
  });
  cases.push({
    name: "receipt replay unknown pool",
    rows: [...rows, receipt(false, "02", false, "unknown")],
    extra: { "catalog.local.yaml": LOCAL, "assets.yaml": "providers:\n  - id: pool-a\n" },
    match: pythonRegex("flip rate: 100[.]0%"),
  });
  const manyIds = Array.from({ length: 70 }, (_, i) => `cand-${String(i).padStart(2, "0")}`);
  const manyCandidates = manyIds.map((id) => `pool-a:${id}@high`);
  cases.push({
    name: "receipt replay with more than 64 candidates",
    rows: [
      ...rows,
      of("select-receipt", "02T09:00:00", {
        role: "implementer",
        complexity: "standard",
        risk: "low",
        candidates: manyCandidates,
        rung: manyCandidates[0],
        score_breakdown: Object.fromEntries(
          manyCandidates.map((rung, i) => [
            rung,
            {
              calibration_replay: {
                hard: [0, 0, 0, 0, 0, 0],
                tail: i,
                pacing: 0,
                emergency: false,
              },
            },
          ]),
        ),
      }),
    ],
    extra: {
      "catalog.local.yaml":
        "models:\n" + manyIds.map((id) => `  - id: ${id}\n    cost: flat`).join("\n") + "\n",
    },
    match: pythonRegex("flip rate: 0[.]0% \\(0/1\\); 0 receipt\\(s\\) without replay inputs"),
  });
  for (const [name, receiptRows, hardA, hardB, code, pattern] of [
    [
      "large priority ordered",
      rows,
      [0, -2_000_000, 0, 0, 0, 0],
      [0, 2_000_000, 0, 0, 0, 0],
      0,
      "invariant violations: 0",
    ],
    [
      "large priority demoted wins",
      rows,
      [0, 5_000_000, 0, 0, 0, 0],
      [1, -5_000_000, 0, 0, 0, 0],
      0,
      "invariant violations: 0",
    ],
    [
      "large priority re-sorts inverted",
      rows,
      [1, -5_000_000, 0, 0, 0, 0],
      [0, 5_000_000, 0, 0, 0, 0],
      0,
      "flip rate: 100[.]0% \\(1/1\\).*invariant violations: 0",
    ],
    [
      "large priority inverted uncovered",
      [],
      [1, -5_000_000, 0, 0, 0, 0],
      [0, 5_000_000, 0, 0, 0, 0],
      1,
      "invariant violations: 1",
    ],
  ] as const) {
    const pair = ["pool-a:model-a@high", "pool-a:model-b@high"];
    cases.push({
      name: `receipt replay ${name}`,
      rows: [
        ...receiptRows,
        of("select-receipt", "02T09:00:00", {
          role: "implementer",
          complexity: "standard",
          risk: "low",
          candidates: pair,
          rung: pair[0],
          score_breakdown: {
            [pair[0] as string]: {
              calibration_replay: { hard: hardA, tail: 0, pacing: 0, emergency: false },
            },
            [pair[1] as string]: {
              calibration_replay: { hard: hardB, tail: 1, pacing: 0, emergency: false },
            },
          },
        }),
      ],
      extra: { "catalog.local.yaml": LOCAL },
      code,
      match: pythonRegex(pattern),
    });
  }
  cases.push({
    name: "extreme positive numeric settings",
    rows: [...mixed, receipt(false, "05")],
    extra: {
      "catalog.local.yaml": LOCAL,
      "assets.yaml":
        "preferences:\n  selection:\n    calibration_prior_weight: 0.0001\n    calibration_half_life_days: 0.0001\n    calibration_scale_per_pct: 5000\n",
    },
    match: pythonRegex("4 predictions; Brier"),
  });
  return cases;
}

const cases: Case[] = [
  ...replayCases(),
  ...clockCases(),
  {
    name: "implicit clock loses decay at a very long half-life",
    implicit: true,
    flags: [...report, "--now", "2026-12-10T00:00:00.000999Z"],
    rows: decaying(5, 537).map((row) =>
      row.event === "select" ? { ...row, ts: "2026-12-09T23:59:57.999463Z" } : row,
    ),
    extra: {
      "assets.yaml":
        "preferences:\n  selection:\n    calibration_half_life_days: 150000000\n  select:\n    measured_cost:\n      window_days: 150000000\n",
    },
    match: pythonRegex("effort-evidence coverage: none"),
    defer: "calibration rounding boundary needs Python",
  },
  {
    name: "implicit clock cannot order a binding within the millisecond",
    implicit: true,
    flags: [...report, "--now", "2026-12-10T00:00:00.000500Z"],
    rows: turn(1).map((row) =>
      row.event === "select"
        ? { ...row, event: "select-receipt", ts: NOW, binding_ts: "2026-12-10T00:00:00.000500Z" }
        : { ...row, ts: NOW },
    ),
    match: pythonRegex("1 finished attempts"),
    defer: "ledger evidence is within the wall clock's current millisecond",
  },
  ...[
    { name: "coverage at the current stamp", rows: decaying(5, 0) },
    {
      name: "coverage for older evidence",
      rows: decaying(6, Math.floor(Math.log2(6 / 5) * 86_400_000_000) - 200),
    },
    {
      name: "rounding for large weights",
      rows: decaying(2000, Math.floor(Math.log2(2000 / 1999.950011) * 86_400_000_000)),
    },
  ].map(({ name, rows }): Case => ({
    name: "implicit clock guards " + name,
    rows,
    implicit: true,
    flags: [
      ...report,
      "--now",
      rows.length > 100 ? "2026-12-10T00:00:00.000999Z" : "2026-12-10T00:00:00.000500Z",
    ],
    match: pythonRegex(rows.length > 100 ? "weight 1999[.]9" : "effort-evidence coverage: none"),
    extra: { "assets.yaml": "preferences:\n  selection:\n    calibration_half_life_days: 1\n" },
    defer: "calibration rounding boundary needs Python",
  })),
  {
    name: "custom ledger and catalog",
    flags: [...check, "--ledger", "other.jsonl", "--catalog", "catalog.yaml"],
    extra: {
      "other.jsonl": mixed.map((row) => JSON.stringify(row) + "\n").join(""),
      "catalog.yaml": LOCAL,
    },
    match: pythonRegex("4 predictions; Brier"),
  },
  {
    name: "numeric settings and exclusions",
    rows: [...mixed, receipt(false, "05")],
    extra: {
      "catalog.local.yaml": LOCAL,
      "assets.yaml":
        "preferences:\n  selection:\n    calibration_prior_weight: 0.5\n    calibration_half_life_days: 0.75\n    calibration_scale_per_pct: 2\n    calibration_exclude: [model-a]\n  select:\n    tie_margin: 2\n",
    },
  },
  {
    name: "independent harness settings",
    rows: mixed,
    extra: {
      "assets.yaml": "harnesses:\n  example:\n    preferences:\n      board: {language: en}\n",
    },
  },

  {
    name: "snapshot changes, reverts and ties",
    rows: timeline,
    match: pythonRegex("snapshot discount: pool-a:model-a 1 attempt"),
  },
  {
    name: "catalog epoch at a prediction cutoff",
    rows: mixed.concat(turn(9, "model-b", "ok", "04")),
    extra: { "catalog.local.yaml": LOCAL + '    prior_epoch: "2026-12-03"\n' },
    match: pythonRegex("snapshot discount: pool-a:model-b"),
  },
  {
    name: "revert supplies previously unknown quality",
    rows: timeline,
    extra: {
      "assets.yaml": "preferences:\n  selection:\n    calibration_unreviewed_ok_weight: 0\n",
    },
  },
  {
    name: "reanchor after 256 half lives",
    rows: [
      ...turn(1, "model-a", "failed").map((row) => ({
        ...row,
        ts: String(row.ts).replace("2026", "2022"),
      })),
      ...mixed,
    ],
    extra: { "assets.yaml": "preferences:\n  selection:\n    calibration_half_life_days: 1\n" },
  },

  ...[1, 48, 2147483647, 2147483648, 4294967296, 9007199254740991].map((hours): Case => ({
    name: `alias and continuation ${hours}`,
    rows: [
      of("select", "01T10:00:00", {
        repo: "old",
        role: "implementer",
        provider: "pool-a",
        model: "model-a",
        effort: "high",
        complexity: "standard",
        risk: "low",
      }),
      of("complete", "02T11:00:00", { role: "implementer", outcome: "ok" }),
    ],
    extra: {
      "assets.yaml": `preferences:
  ledger:
    repo_aliases: {old: orchard}
  history:
    continuation_hours: ${hours}
providers:
  - id: pool-a
    aliases: [example]
`,
    },
  })),

  {
    name: "walk-forward above 2048 samples",
    rows: Array.from({ length: 2108 }, (_, i) => turn(i)).flat(),
    match: pythonRegex("2108 predictions; Brier"),
  },
  {
    name: "implicit clock cannot resolve evidence inside the current millisecond",
    implicit: true,
    rows: [of("complete", "10T00:00:00.000500", { role: "implementer", outcome: "ok" })],
    defer: "ledger evidence is within the wall clock's current millisecond",
  },
  {
    name: "implicit clock admits past evidence and skips future turns",
    implicit: true,
    rows: [...turn(1), ...turn(2, "model-b", "failed", "11")],
    match: pythonRegex("1 predictions; Brier"),
  },
  ...["[]", "[model-a, model-b]", "\n      - model-a"].map((list): Case => ({
    name: `model avoidance does not hide past outcomes: ${list}`,
    rows: mixed,
    extra: { "assets.yaml": `preferences:\n  models:\n    avoid: ${list}\n` },
    match: pythonRegex("4 predictions; Brier"),
  })),
  ...["bad", "[false]", "['  ']", "null"].map((list): Case => ({
    name: `invalid avoid list: ${list}`,
    extra: { "assets.yaml": `preferences:\n  models:\n    avoid: ${list}\n` },
    defer: "model preferences need Python",
    code: 1,
  })),
  {
    name: "--help",
    flags: ["--help"],
  },
  {
    name: "--pacing",
    flags: ["--pacing"],
    match: pythonRegex("ok: quota pacing"),
  },
  {
    name: "filtered listing",
    rows: turn(1),
    flags: ["--ref", "item-1", "--last", "1"],
  },
  {
    name: "invalid model preferences",
    extra: { "assets.yaml": "preferences:\n  models: bad\n" },
    defer: "model preferences need Python",
    code: 1,
  },
  ...[
    ["high", "high!"],
    ['a"b', "a[b"],
    ["a", "a "],
  ].map((efforts): Case => ({
    name: `tuple order for ${JSON.stringify(efforts)}`,
    rows: efforts.flatMap((effort, index) =>
      turn(index, "model-a", "failed").map((row) => ({ ...row, effort })),
    ),
  })),
  ...[false, true].map((full): Case => ({
    name: full ? "full reports all rungs" : "default report caps rungs",
    rows: Array.from({ length: 11 }, (_, index) => turn(index, `model-${index}`, "failed")).flat(),
    flags: full ? [...report, "--full"] : report,
    match: full ? pythonRegex("model-9@high") : pythonRegex("1 more"),
  })),
  {
    name: "replacement lineage",
    rows: [...turn(1, "model-a", "failed"), ...turn(2, "model-b")],
    extra: { "catalog.local.yaml": LOCAL + "    replaces: model-a\n" },
  },
  {
    name: "walk-forward evidence gates pass",
    rows: [
      ...Array.from({ length: 8 }, (_batch, batch) =>
        Array.from({ length: 6 }, (_, i) =>
          turn(
            batch * 6 + i,
            i < 3 ? "model-a" : "model-b",
            i < 3 ? "failed" : "ok",
            String(batch + 1).padStart(2, "0"),
          ),
        ).flat(),
      ).flat(),
      receipt(false, "09"),
      receipt(false, "09", true),
      receipt(false, "09", true),
    ],
    extra: { "catalog.local.yaml": LOCAL },
    match: pythonRegex("evidence gates passed"),
  },
  { name: "empty check", match: pythonRegex(String.raw`0 predictions; Brier n/a`) },
  { name: "one sample", rows: turn(1), match: pythonRegex(String.raw`1 predictions; Brier`) },
  {
    name: "exactly five same-time samples",
    rows: threshold,
    match: pythonRegex(String.raw`effort-evidence coverage: model-a@high standard \(0 escalated\)`),
    extra: {},
    flags: [...check, "--now", "2026-12-01T11:00:00Z"],
  },
  {
    name: "multiple models, ties, Unicode, first and last folds",
    rows: mixed,
    match: pythonRegex(String.raw`4 predictions; Brier`),
  },
  {
    name: "valid receipt",
    rows: [receipt(), ...mixed],
    extra: { "catalog.local.yaml": LOCAL },
    match: pythonRegex(
      String.raw`flip rate: 0\.0% \(0/1\); 0 receipt\(s\) without replay inputs; invariant violations: 0`,
    ),
  },
  {
    name: "covered replay changes the winner",
    rows: [
      ...[1, 2, 3, 4].flatMap((index) => turn(index, "model-a", "failed")),
      ...[5, 6, 7, 8].flatMap((index) => turn(index, "model-b")),
      receipt(false, "02"),
    ],
    extra: { "catalog.local.yaml": LOCAL },
    match: pythonRegex(String.raw`flip rate: 100\.0% \(1/1\)`),
  },
  {
    name: "split storage stays with Python",
    defer: "ledger.layout needs Python",
    extra: { "assets.yaml": "preferences:\n  ledger:\n    layout: split\n" },
  },
  {
    name: "revised samples score as severe",
    rows: [...turn(1), of("revert", "02T10:00:00", { ref: "item-1" })],
  },
  {
    name: "inverted hard precedence",
    rows: [receipt(true)],
    extra: { "catalog.local.yaml": LOCAL },
    code: 1,
    match: pythonRegex(String.raw`invariant violations: 1`),
  },
  {
    name: "missing replay inputs",
    rows: [
      of("select-receipt", "01T09:00:00", {
        role: "implementer",
        complexity: "standard",
        risk: "low",
      }),
    ],
    match: pythonRegex(String.raw`1 receipt\(s\) without replay inputs`),
  },
  {
    name: "check alone",
    flags: ["--check"],
    code: 1,
    match: pythonRegex(String.raw`pass --calibration with --check`),
  },
  {
    name: "accepted unused filters",
    rows: mixed,
    flags: [...check, "--since", "invalid", "--complexity", "trivial", "--risk", "high"],
    match: pythonRegex(String.raw`4 predictions; Brier`),
  },
  {
    name: "argparse option error",
    flags: [...check, "--risk", "invalid"],
    code: 2,
  },
  {
    name: "argparse exclusivity",
    flags: [...check, "--models"],
    code: 2,
  },
  {
    name: "invalid clock",
    flags: [...check, "--now", "2026-12-01"],
    code: 1,
    match: pythonRegex(String.raw`pass an ISO timestamp`),
  },
  {
    name: "another role",
    flags: [...check, "--role", "reviewer"],
    match: pythonRegex(String.raw`unavailable for reviewer`),
  },
  {
    name: "archive, malformed JSON and an unknown event",
    extra: {
      "ledger.jsonl.archive-0000000000000001":
        turn(1)
          .map((r) => JSON.stringify(r))
          .join("\n") + "\n",
      "ledger.jsonl": 'invalid JSON\n{"event":"future-event","ts":"2026-12-01T00:00:00Z"}\n',
    },
    match: pythonRegex(String.raw`1 predictions; Brier`),
  },
  ...["off", "advisory", "on", "auto"].map((mode): Case => ({
    name: `report for ${mode}`,
    rows: mixed,
    flags: report,
    extra: { "assets.yaml": `preferences:\n  selection:\n    calibration: ${mode}\n` },
    match: pythonRegex(`ok: calibration ${mode}; 4 finished attempts`),
  })),
];

function snapshot(folder: string): string[] {
  return readdirSync(folder)
    .sort()
    .map((file) => `${file}:${readFileSync(join(folder, file), "base64")}`);
}

for (const item of cases) {
  await test(`history calibration matches Python: ${item.name}`, (t) => {
    const base = mkdtempSync(join(tmpdir(), "history-calibration-"));
    try {
      const folder = write(base, 0, item.rows ?? []);
      for (const [file, data] of Object.entries(item.extra ?? {}))
        writeFileSync(join(folder, file), data);
      const assetsPath = join(folder, "assets.yaml");
      const env = {
        HOME: folder,
        ...(item.harness !== undefined ? { AGENT_ORCHESTRATION_HARNESS: item.harness } : {}),
        LANG: "C.UTF-8",
        PATH: process.env.PATH ?? "",
        AO_LEDGER_CACHE: "0",
        AGENT_ORCHESTRATION_ASSETS: assetsPath,
      };
      const args = [...(item.flags ?? check)];
      if (args.includes("--calibration") && !args.includes("--now")) args.push("--now", NOW);
      const before = snapshot(folder);
      const expected = spawnSync("python3", ["-I", ORCH.pathname, "history", ...args], {
        cwd: folder,
        env: { ...env, _AO_HANDED_OFF: "1" },
        encoding: "utf8",
        timeout: 10_000,
      });
      assert.equal(expected.status, item.code ?? 0, expected.stdout + expected.stderr);
      if (item.match !== undefined) assert.match(expected.stdout, item.match);
      assert.deepEqual(snapshot(folder), before);
      if (item.implicit === true) {
        args.splice(-2);
        t.mock.method(Date, "now", () => Date.parse(NOW));
      }
      const actual = runLedgerCommand("history", Object.freeze(args), {
        cwd: folder,
        assetsPath,
        env,
      });
      if (item.defer !== undefined)
        assert.deepEqual(actual, { status: "defer", reason: item.defer });
      else
        assert.deepEqual(actual, {
          status: "handled",
          exitCode: expected.status,
          stdout: expected.stdout,
          stderr: expected.stderr,
        });
      assert.deepEqual(snapshot(folder), before);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
}

await test("history calibration diagnoses before opening files for unsupported options", () => {
  const cwd = join(tmpdir(), "history-calibration-missing");
  const assetsPath = join(cwd, "assets.yaml");
  const env = { AO_LEDGER_CACHE: "0" };
  assert.deepEqual(
    runLedgerCommand("history", [...check, "--risk", "invalid", "--now", NOW], {
      cwd,
      assetsPath,
      env,
    }),
    {
      status: "handled",
      exitCode: 2,
      stdout: "",
      stderr:
        "usage: orch.py history [options] [--ledger FILE]\norch.py history: error: argument --risk: invalid choice: 'invalid'; valid values: low|medium|high\n",
    },
  );
});

type WireCase = {
  implicit?: boolean;
  name: string;
  rows?: Row[];
  setup?: (cwd: string, assets: string) => void;
  refusal?: string;
};
const unusualRung = "pool-a:módelo@high";
const huge = "9".repeat(310);
const wireCases: WireCase[] = [
  {
    name: "implicit clock with insufficient decay precision",
    implicit: true,
    rows: precisionRows,
    setup: (_cwd, assets) =>
      writeFileSync(
        assets,
        "preferences:\n  selection:\n    calibration_half_life_days: 50000000\n    calibration_unreviewed_ok_weight: 0.0000000000000005\n",
      ),
  },
  { name: "effective rung", rows: turn(0).map((row) => ({ ...row, effective: unusualRung })) },
  {
    name: "receipt rung",
    rows: [{ ...receipt(), candidates: [unusualRung, "pool-a:model-b@high"] }],
  },
  {
    name: "escalation rung",
    rows: [...turn(0), of("escalate", "01T10:30:00", { ref: "item-0", to: unusualRung })],
  },
  { name: "model text", rows: turn(0, "model-\u088f") },
  { name: "effort text", rows: turn(0).map((row) => ({ ...row, effort: "high-\u088f" })) },
  {
    name: "exclusion text",
    setup: (_cwd, assets) =>
      writeFileSync(assets, "preferences:\n  selection:\n    calibration_exclude: ['\u088f']\n"),
  },
  ...[String.raw`"\u0000"`, "NaN", "Infinity", "1e400", huge].map((token): WireCase => ({
    name: `unsupported JSON token ${token.slice(0, 16)}`,
    setup: (cwd) =>
      writeFileSync(join(cwd, "ledger.jsonl"), `{"event":"usage","value":${token}}\n`),
  })),
  {
    name: "cyclic catalog symlinks",
    setup: (cwd) => {
      rmSync(join(cwd, "catalog.local.yaml"));
      symlinkSync("catalog.link", join(cwd, "catalog.local.yaml"));
      symlinkSync("catalog.local.yaml", join(cwd, "catalog.link"));
    },
  },
  {
    name: "catalog parser stack exhaustion",
    setup: (cwd) =>
      writeFileSync(
        join(cwd, "catalog.local.yaml"),
        `models: ${"[".repeat(7000)}0${"]".repeat(7000)}\n`,
      ),
  },
  { name: "unreadable catalog", setup: (cwd) => chmodSync(join(cwd, "catalog.local.yaml"), 0) },
  ...["prior_weight", "half_life_days", "scale_per_pct"].map((key): WireCase => ({
    name: `overflowing calibration ${key}`,
    rows: [...turn(1, "model-a", "failed"), ...turn(2, "model-b"), receipt(false, "02")],
    refusal: `error: selection.calibration_${key} exceeds the supported numeric range\naction: set selection.calibration_${key} to a finite positive number in assets.yaml and rerun\n`,
    setup: (_cwd, assets) =>
      writeFileSync(assets, `preferences:\n  selection:\n    calibration_${key}: ${huge}\n`),
  })),
];

function wireSnapshot(folder: string): string[] {
  return readdirSync(folder)
    .sort()
    .map((file) => {
      const path = join(folder, file);
      const info = lstatSync(path);
      if (info.isSymbolicLink()) return `${file}:${readlinkSync(path)}`;
      return `${file}:${info.mode}:${(info.mode & 0o444) === 0 ? "" : readFileSync(path, "base64")}`;
    });
}

for (const { name, rows = [], setup, implicit, refusal } of wireCases) {
  const outcome = refusal === undefined ? "defers silently" : "refuses with a repair action";
  await test(`history calibration ${outcome} through the wire: ${name}`, async (t) => {
    const base = mkdtempSync(join(tmpdir(), "calibration-wire-"));
    try {
      const cwd = write(base, 0, rows);
      const assetsPath = join(cwd, "assets.yaml");
      writeFileSync(assetsPath, "");
      writeFileSync(join(cwd, "catalog.local.yaml"), LOCAL);
      setup?.(cwd, assetsPath);
      const env = {
        HOME: cwd,
        AGENT_ORCHESTRATION_ASSETS: assetsPath,
        AO_ENGINE: "ts",
        AO_LEDGER_CACHE: "0",
      };
      const clock = implicit === true ? [] : ["--now", NOW];
      if (implicit === true) t.mock.method(Date, "now", () => Date.parse(NOW));
      const args = Object.freeze(["history", ...check, ...clock]);
      const before = wireSnapshot(cwd);
      const streams: string[] = [];
      const collect = (value: string | Buffer): void => {
        streams.push(String(value));
      };
      const code = await runNodePorted(args, { env, cwd, stdout: collect, stderr: collect });
      assert.equal(code, refusal === undefined ? undefined : 1);
      assert.deepEqual(streams, refusal === undefined ? [] : [refusal]);
      assert.deepEqual(wireSnapshot(cwd), before);
      assert.deepEqual(args, ["history", ...check, ...clock]);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
}
