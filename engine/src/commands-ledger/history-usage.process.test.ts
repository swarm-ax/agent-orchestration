import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { runLedgerCommand } from "./entry.ts";

const orch = new URL("../../../skills/agent-orchestration/scripts/orch.py", import.meta.url);
const archive = "ledger.jsonl.archive-0000000000000001";
const active = "ledger.jsonl";

const usage = (fields: Record<string, unknown>): string =>
  JSON.stringify({ event: "usage", role: "reviewer", ref: "item-7", ...fields }) + "\n";

const recorded =
  usage({
    model: "alpha",
    usage: {
      input_tokens: { value: 123456, provenance: "observed" },
      cached_input_tokens: { value: -2, provenance: "estimated" },
      context_window: { value: 2_000_000, provenance: "estimated" },
      usd: { value: 0.00003125, provenance: "observed" },
    },
  }) +
  usage({
    model: "alpha",
    ref: "./work/item-7/",
    usage: {
      input_tokens: { value: 123457, provenance: "estimated" },
      usd: { value: 0.0000625, provenance: "estimated" },
      duration_ms: { value: false, provenance: "observed" },
    },
  }) +
  usage({
    model: "not a model ID",
    role: "implementer",
    ref: "item-8",
    usage: { output_tokens: { value: 15 }, duration_ms: 3 },
  }) +
  '{"event":"usage","usage":{"output_tokens":{"value":1.0,"provenance":"observed"}}}\n';

const manyModels = Array.from({ length: 12 }, (_, i) => usage({ model: `model-${i}` })).join("");
const files = {
  [archive]: usage({
    model: "archive",
    usage: { input_tokens: { value: 40, provenance: "observed" } },
  }),
  [active]: recorded,
};

const runtime = (kind: string, seconds?: number): string =>
  JSON.stringify({
    event: "runtime-evidence",
    kind,
    id: "test-1",
    version: "1",
    target: "a",
    evidence: "log",
    seconds,
  }) + "\n";

const matching: [string, string[], Record<string, string>][] = [
  [
    "inactive runtime rows",
    [],
    {
      [active]:
        '{"event":"runtime-evidence"}\n' +
        runtime("native-build", 29.5) +
        runtime("upgrade-success") +
        runtime("compiler-gap") +
        runtime("unrecognised") +
        recorded,
    },
  ],
  ["without usage", [], { [active]: '{"event":"select"}\n' }],
  [
    "integer sum past the safe integer range",
    ["--by", "model"],
    {
      [active]: [Number.MAX_SAFE_INTEGER, 57, 74]
        .map((value) => usage({ model: "big", usage: { output_tokens: { value } } }))
        .join(""),
    },
  ],
  ["provenance and means", [], files],
  ["role and normalized ref", ["--role", "reviewer", "--ref", "item-7"], files],
  ["most recent rows across segments", ["--last", "4"], files],
  ["archive only", [], { [archive]: files[archive] }],
  ["filter before limiting", ["--role", "reviewer", "--last", "2"], files],
  ["hidden amounts", ["--hide-amounts"], files],
  ["by model", ["--by=model"], files],
  ["by model with hidden amounts", ["--by", "model", "--hide-amounts"], files],
  ["model cap", ["--by", "model"], { [active]: manyModels }],
  ["full model list", ["--by", "model", "--full"], { [active]: manyModels }],
  ["zero last", ["--last", "0"], files],
  ["unsupported grouping", ["--by", "model,effort"], files],
  [
    "tier without provider",
    [],
    { [active]: usage({ service_tier: "fast", tier_thread: "thread-1" }) },
  ],
  [
    "standard service tier",
    [],
    { [active]: usage({ provider: "codex", service_tier: "default", tier_thread: "thread-1" }) },
  ],
  [
    "blank service tier",
    [],
    { [active]: usage({ provider: "codex", service_tier: "  ", tier_thread: "thread-1" }) },
  ],
  [
    "fast service tier without tier_thread",
    [],
    { [active]: usage({ provider: "codex", service_tier: "fast" }) },
  ],
];

const deferred: [string, Record<string, string>][] = [
  ["strict malformed archive", { ...files, [archive]: "[]\n" }],
  ["runtime evidence that produces an advisory", { [active]: runtime("native-build", 30.5) }],
  ["integers outside the safe range", { [active]: usage({ usage: { usd: { value: 2 ** 53 } } }) }],
  [
    "local quirks that change the standard tiers",
    {
      "assets.yaml": "providers: []\n",
      "catalog.local.yaml": "quirks:\n  codex: {standard_service_tiers: [flex]}\n",
      [active]: usage({
        role: "implementer",
        provider: "codex",
        service_tier: "default",
        tier_thread: "thread-1",
      }),
    },
  ],
  [
    "broken local catalog beside a service_tier row",
    {
      "assets.yaml": "providers: []\n",
      "catalog.local.yaml": "index_versions: 1\n",
      [active]: usage({
        role: "implementer",
        provider: "codex",
        service_tier: "default",
        tier_thread: "thread-1",
      }),
    },
  ],
];

function withLedger(
  records: Record<string, string>,
  run: (cwd: string, assetsPath: string, env: Record<string, string>) => void,
): void {
  const cwd = mkdtempSync(join(tmpdir(), "history-usage-"));
  const assetsPath = join(cwd, "assets.yaml");
  const env = {
    PATH: process.env.PATH ?? "",
    HOME: cwd,
    AGENT_ORCHESTRATION_ASSETS: assetsPath,
    LANG: "C.UTF-8",
    PYTHONDONTWRITEBYTECODE: "1",
    _AO_HANDED_OFF: "1",
  };
  try {
    for (const [name, data] of Object.entries(records)) writeFileSync(join(cwd, name), data);
    run(cwd, assetsPath, env);
    assert.deepEqual(readdirSync(cwd).sort(), Object.keys(records).sort());
    for (const [name, data] of Object.entries(records))
      assert.equal(readFileSync(join(cwd, name), "utf8"), data);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

for (const [name, flags, records] of matching) {
  void test(`history --usage matches Python for ${name}`, () => {
    withLedger(records, (cwd, assetsPath, env) => {
      const args = ["--usage", ...flags];
      const actual = runLedgerCommand("history", args, { cwd, assetsPath, env });
      assert.equal(actual.status, "handled", JSON.stringify(actual));
      const python = spawnSync("python3", [orch.pathname, "history", ...args], {
        cwd,
        env,
        encoding: "utf8",
        timeout: 10_000,
      });
      assert.ifError(python.error);
      assert.deepEqual(
        [actual.exitCode, actual.stdout, actual.stderr],
        [python.status, python.stdout, python.stderr],
      );
    });
  });
}

for (const [name, records] of deferred) {
  void test(`history --usage defers for ${name}`, () => {
    withLedger(records, (cwd, assetsPath, env) => {
      assert.equal(
        runLedgerCommand("history", ["--usage"], { cwd, assetsPath, env }).status,
        "defer",
      );
    });
  });
}
