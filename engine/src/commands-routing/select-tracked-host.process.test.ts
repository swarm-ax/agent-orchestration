import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import test from "node:test";

import { fixture, pythonSelect } from "../../tooling/parity/select-journal-fixture.ts";
import { pythonRegex } from "../parity/regex.ts";
import { runSelect } from "./entry.ts";

const HEX32 = pythonRegex(String.raw`^[0-9a-f]{32}\Z`);
const SELECTION_HEX = pythonRegex(String.raw`(--selection )[0-9a-f]{32}\b`, "g");

const OFFERS = "claude:claude-opus-5-5,codex:gpt-6-2-sol";
const HOST_ASSETS = [
  "version: 1",
  "preferences:",
  "  pay_per_use: never",
  "  selection: {receipt_ttl_hours: 876000}",
  "  ledger:",
  '    repo_aliases: {orchard-old: orchard, "huerto-añejo": orchard}',
  "providers:",
  "  - id: claude",
  "    status: ok",
  "    aliases: {claude-local: [bramble-account]}",
  "  - id: codex",
  "    status: ok",
  "    policy: spend-first",
  "    aliases: {codex-local: [thistle-account], t3: [sorrel-account]}",
  "",
].join("\n");

const LEGACY_ROWS =
  [
    JSON.stringify({
      event: "select",
      ts: "2026-12-01T10:10:00+00:00",
      repo: "orchard",
      ref: "item-7",
      run_id: "legacy-1",
      role: "implementer",
      provider: "claude",
      model: "claude-opus-5-5",
      effort: "high",
    }),
    JSON.stringify({
      event: "review-round",
      ts: "2026-12-01T10:13:00+00:00",
      repo: "orchard",
      ref: "item-7",
      run_id: "rev-1",
      role: "reviewer",
      provider: "codex",
      model: "gpt-6-2-sol",
      effort: "high",
      result: "clean",
    }),
  ].join("\n") + "\n";

function maskVolatile(line: string): Record<string, unknown> {
  const row = JSON.parse(line) as Record<string, unknown>;
  delete row.ts;
  delete row.idempotency_key;
  delete row.host_id;
  if (typeof row.run_id === "string" && HEX32.test(row.run_id)) row.run_id = "<auto>";
  return row;
}

function maskStdout(text: string): string {
  return text.replaceAll(SELECTION_HEX, "$1<auto>");
}

for (const [name, args] of [
  [
    "tracked implementer with host-shape aliases, ttl and legacy rows",
    [
      "--available",
      OFFERS,
      "--role",
      "implementer",
      "--complexity",
      "standard",
      "--risk",
      "low",
      "--ref",
      "item-7",
      "--run-id",
      "auto",
    ],
  ],
  [
    "tracked reviewer with host-shape aliases, ttl and legacy rows",
    [
      "--available",
      OFFERS,
      "--role",
      "reviewer",
      "--complexity",
      "standard",
      "--risk",
      "low",
      "--implementer",
      "gpt-6-2-sol",
      "--ref",
      "item-7",
      "--run-id",
      "auto",
    ],
  ],
  [
    "default implementer role with rubric and auto run-id",
    [
      "--available",
      OFFERS,
      "--ref",
      "item-7",
      "--rubric",
      "size=1,uncertainty=1,deps=1,consequences=1,verification=1,coordination=1",
      "--run-id",
      "auto",
      "--complexity",
      "standard",
      "--risk",
      "low",
    ],
  ],
  [
    "tracked implementer override with auto run-id",
    [
      "--available",
      OFFERS,
      "--override",
      "codex:gpt-6-2-sol@medium",
      "--reason",
      "trial",
      "--ref",
      "item-7",
      "--complexity",
      "standard",
      "--risk",
      "low",
    ],
  ],
] as const) {
  await test(`parity: ${name}`, () =>
    fixture((box) => {
      writeFileSync(box.env.assetsPath, HOST_ASSETS);
      writeFileSync(box.ledger, LEGACY_ROWS);
      const env = { ...box.env, env: { ...box.env.env, T3CODE_THREAD_ID: "t-1" } };
      const native = runSelect([...args], env);
      assert.equal(native.kind, "handled");
      assert.equal(native.exitCode, 0);
      const nativeRow = readFileSync(box.ledger, "utf8").trim().split("\n").at(-1) ?? "";
      fixture((other) => {
        writeFileSync(other.env.assetsPath, HOST_ASSETS);
        writeFileSync(other.ledger, LEGACY_ROWS);
        const oracle = pythonSelect(
          { ...other, env: { ...other.env, env: { ...other.env.env, T3CODE_THREAD_ID: "t-1" } } },
          [...args],
        );
        assert.equal(oracle.status, 0, oracle.stdout + oracle.stderr);
        assert.equal(maskStdout(native.stdout), maskStdout(oracle.stdout));
        assert.equal(native.stderr, oracle.stderr);
        const oracleRow = readFileSync(other.ledger, "utf8").trim().split("\n").at(-1) ?? "";
        assert.deepEqual(maskVolatile(nativeRow), maskVolatile(oracleRow));
      });
    }));
}

for (const [name, assets, args, reason] of [
  [
    "override effort below floor defers before lock",
    HOST_ASSETS,
    [
      "--available",
      OFFERS,
      "--override",
      "codex:gpt-6-2-sol@low",
      "--reason",
      "trial",
      "--ref",
      "item-7",
      "--complexity",
      "hard",
      "--risk",
      "low",
    ],
    "override target needs Python",
  ],
  [
    "override on avoid pool defers before lock",
    HOST_ASSETS.replace("policy: spend-first", "policy: avoid"),
    [
      "--available",
      OFFERS,
      "--override",
      "codex:gpt-6-2-sol@medium",
      "--reason",
      "trial",
      "--ref",
      "item-7",
      "--complexity",
      "standard",
      "--risk",
      "low",
    ],
    "override notes need Python",
  ],
  [
    "non-ttl selection preference still defers",
    HOST_ASSETS.replace(
      "selection: {receipt_ttl_hours: 876000}",
      "selection: {receipt_ttl_hours: 876000, tie_margin: 2}",
    ),
    [
      "--available",
      OFFERS,
      "--role",
      "implementer",
      "--complexity",
      "standard",
      "--risk",
      "low",
      "--ref",
      "item-7",
    ],
    "the assets file needs the full check",
  ],
  [
    "invalid harness alias key still defers",
    HOST_ASSETS.replace("claude-local:", '"bad key":'),
    [
      "--available",
      OFFERS,
      "--role",
      "implementer",
      "--complexity",
      "standard",
      "--risk",
      "low",
      "--ref",
      "item-7",
    ],
    "YAML needs Python",
  ],
] as const) {
  await test(`fail-closed: ${name}`, () =>
    fixture((box) => {
      writeFileSync(box.env.assetsPath, assets);
      const before = readFileSync(box.ledger);
      const native = runSelect([...args], {
        ...box.env,
        env: { ...box.env.env, T3CODE_THREAD_ID: "t-1" },
        selectHooks: { beforeLock: () => assert.fail("deferred select acquired a lock") },
      });
      assert.deepEqual(native, { kind: "defer", reason });
      assert.deepEqual(readFileSync(box.ledger), before);
    }));
}
