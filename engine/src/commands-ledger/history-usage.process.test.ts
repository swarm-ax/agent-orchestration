import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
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

const threadKey = (id: string): string => createHash("sha256").update(id).digest("hex");
const fastFriction = (id: string): string =>
  JSON.stringify({
    event: "friction",
    failure_class: "unapproved-fast-tier",
    thread_key: threadKey(id),
  }) + "\n";

const matching: [string, string[], Record<string, string>][] = [
  ["without usage", [], { [active]: '{"event":"select"}\n' }],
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
  [
    "past unapproved fast tier already recorded in friction",
    [],
    {
      "assets.yaml": "providers: []\n",
      [active]:
        usage({ provider: "codex", service_tier: "ultrafast", tier_thread: "thread-1" }) +
        fastFriction("thread-1"),
    },
  ],
  [
    "multiple past unapproved fast runs across threads",
    ["--by", "model"],
    {
      "assets.yaml": "providers: []\n",
      [archive]: fastFriction("thread-1") + fastFriction("thread-2"),
      [active]:
        usage({
          model: "alpha",
          provider: "codex",
          service_tier: "fast",
          tier_thread: "thread-1",
        }) +
        usage({ model: "alpha", source: "codex", service_tier: "fast", tier_thread: "thread-1" }) +
        usage({
          model: "alpha",
          provider: "codex",
          service_tier: "ultrafast",
          tier_thread: "thread-2",
        }),
    },
  ],
  [
    "fast tier with flag_unapproved_fast disabled",
    [],
    {
      "assets.yaml": "preferences:\n  usage:\n    flag_unapproved_fast: false\nproviders: []\n",
      [active]: usage({ provider: "codex", service_tier: "fast", tier_thread: "thread-unseen" }),
    },
  ],
  [
    "past unapproved fast tier filtered by --last",
    ["--last", "1"],
    {
      "assets.yaml": "providers: []\n",
      [active]:
        usage({ provider: "codex", service_tier: "fast", tier_thread: "thread-1" }) +
        usage({ model: "alpha" }) +
        fastFriction("thread-1"),
    },
  ],
];

const deferred: [string, Record<string, string>][] = [
  ["strict malformed archive", { ...files, [archive]: "[]\n" }],
  ["runtime evidence", { [active]: '{"event":"runtime-evidence"}\n' }],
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
  pythonMayLock = false,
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
    if (!pythonMayLock) assert.deepEqual(readdirSync(cwd).sort(), Object.keys(records).sort());
    for (const [name, data] of Object.entries(records))
      assert.equal(readFileSync(join(cwd, name), "utf8"), data);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

for (const [name, flags, records] of matching) {
  void test(`history --usage matches Python for ${name}`, () => {
    const pythonMayLock = name.includes("past unapproved fast");
    withLedger(
      records,
      (cwd, assetsPath, env) => {
        const args = ["--usage", ...flags];
        const actual = runLedgerCommand("history", args, { cwd, assetsPath, env });
        assert.equal(actual.status, "handled", JSON.stringify(actual));
        assert.deepEqual(readdirSync(cwd).sort(), Object.keys(records).sort());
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
      },
      pythonMayLock,
    );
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
