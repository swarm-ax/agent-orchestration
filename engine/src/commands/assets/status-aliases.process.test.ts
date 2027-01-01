import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { PROCESS_HANG_TIMEOUT_MS } from "../../../tooling/process-timeout.fixture.ts";
import { comparableFile, guardDefer, tree } from "../../slice-router/host-shape/tree.ts";
import { runStatusCommand } from "./status.ts";

const oracle = fileURLToPath(
  new URL("../../../../skills/agent-orchestration/scripts/orch.py", import.meta.url),
);
const shared = "    aliases:\n      t3: [route, extra]\n      codex: codex-route\n";
const fixtures = [
  ["active scope", shared, "", "ROUTE", { T3CODE_THREAD_ID: "t-1" }, true],
  ["unique without a harness", shared, "", "route", {}, true],
  ["inactive scope", shared, "", "codex-route", { T3CODE_THREAD_ID: "t-1" }, true],
  [
    "explicit harness wins over thread signals",
    shared,
    "",
    "codex-route",
    { T3CODE_THREAD_ID: "t-1", AGENT_ORCHESTRATION_HARNESS: "\u0085codex\u0085" },
    true,
  ],
  [
    "one alias maps to different pools in different harnesses",
    shared,
    "    aliases: {codex: route}\n",
    "route",
    { CODEX_THREAD_ID: "c-1" },
    true,
  ],
  ["ambiguous without a harness", shared, "    aliases: {codex: route}\n", "route", {}, false],
  [
    "scoped alias collides with a canonical ID",
    "    aliases: {t3: beta}\n",
    "",
    "beta",
    { T3CODE_THREAD_ID: "t-1" },
    false,
  ],
  [
    "global and scoped alias collide",
    shared,
    "    aliases: [route]\n",
    "route",
    { T3CODE_THREAD_ID: "t-1" },
    false,
  ],
  ["invalid scope key", "    aliases: {bad/scope: route}\n", "", "alpha", {}, false],
  ["null scoped value", "    aliases: {t3: null}\n", "", "alpha", {}, false],
  ["invalid scoped alias", "    aliases: {t3: 'two words'}\n", "", "alpha", {}, false],
  // Python appends an unquoted `providers:` line before it resolves the ID.
  ["quoted providers key", "", "", "alpha", { T3CODE_THREAD_ID: "t-1" }, true, '"providers"'],
] as const;

for (const [label, aliases, otherAliases, provider, harnessEnv, handled, key] of fixtures) {
  void test(`status scoped aliases: ${label}`, (t) => {
    const home = mkdtempSync(join(tmpdir(), "ao-status-aliases-"));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const file = join(home, "assets.yaml");
    const initial = `version: 1\n${key ?? "providers"}:\n  - id: alpha\n${aliases}  - id: beta\n${otherAliases}`;
    const env = {
      HOME: home,
      PATH: process.env.PATH,
      TZ: process.env.TZ,
      AO_NATIVE: "0",
      AO_REQUIRE_ENGINE_SANDBOX: "1",
      AGENT_ORCHESTRATION_ASSETS: file,
      ...harnessEnv,
    };
    const args = [provider, "low", "--now", "2026-12-25T01:02:03+00:00"];
    writeFileSync(file, initial, { mode: 0o600 });
    const before = tree(home);
    const result = guardDefer(["status", ...args], () => runStatusCommand(args, { env }));
    if (!handled) {
      assert.equal(result.status, "defer");
      assert.deepEqual(tree(home), before);
    }

    const engineFiles = tree(home);
    const pythonHome = mkdtempSync(join(tmpdir(), "ao-status-oracle-"));
    t.after(() => rmSync(pythonHome, { recursive: true, force: true }));
    const pythonFile = join(pythonHome, "assets.yaml");
    writeFileSync(pythonFile, initial, { mode: 0o600 });
    const python = spawnSync("python3", [oracle, "status", ...args], {
      env: { ...env, HOME: pythonHome, AGENT_ORCHESTRATION_ASSETS: pythonFile },
      encoding: "utf8",
      timeout: PROCESS_HANG_TIMEOUT_MS,
    });
    assert.ifError(python.error);
    if (!handled) {
      assert.equal(python.status, 1);
      assert.ok(python.stdout.startsWith("action: "), python.stdout);
      return;
    }
    assert.equal(result.status, "handled");
    assert.deepEqual(
      [result.exitCode, result.stdout, result.stderr],
      [python.status, python.stdout, python.stderr],
    );
    const normalize = (files: ReturnType<typeof tree>) => {
      const ran = { start: 0, end: 0, input: initial };
      return Object.fromEntries(
        Object.entries(files).map(([name, content]) => [name, comparableFile(name, content, ran)]),
      );
    };
    assert.deepEqual(normalize(engineFiles), normalize(tree(pythonHome)));
  });
}

for (const TZ of ["America/New_York", "Etc/GMT+7", "EST5EDT", "", "Invalid/Zone"])
  void test(`status reads a time without an offset in the caller's zone ${TZ || '""'}`, (t) => {
    const prior = process.env.TZ;
    process.env.TZ = "Asia/Tokyo";
    t.after(() => {
      if (prior === undefined) delete process.env.TZ;
      else process.env.TZ = prior;
    });
    for (const now of ["2026-12-25T01:02:03", "2026-12-25"]) {
      const [ours, theirs] = ["engine", "oracle"].map((side) => {
        const home = mkdtempSync(join(tmpdir(), "ao-status-zone-"));
        t.after(() => rmSync(home, { recursive: true, force: true }));
        const file = join(home, "assets.yaml");
        writeFileSync(file, "version: 1\nproviders:\n  - id: alpha\n", { mode: 0o600 });
        const env = {
          HOME: home,
          PATH: process.env.PATH,
          TZ,
          AO_NATIVE: "0",
          AO_REQUIRE_ENGINE_SANDBOX: "1",
          AGENT_ORCHESTRATION_ASSETS: file,
        };
        const args = ["alpha", "low", "--now", now];
        if (side === "engine") {
          const { status, ...result } = runStatusCommand(args, { env });
          assert.equal(status, "handled", JSON.stringify(result));
          return { result, text: readFileSync(file, "utf8") };
        }
        const python = spawnSync("python3", [oracle, "status", ...args], {
          env,
          encoding: "utf8",
          timeout: PROCESS_HANG_TIMEOUT_MS,
        });
        assert.ifError(python.error);
        const { stdout, stderr } = python;
        return {
          result: { exitCode: python.status, stdout, stderr },
          text: readFileSync(file, "utf8"),
        };
      });
      assert.deepEqual(ours, theirs);
      assert.equal(ours?.text.includes("2026-12-25"), true);
    }
  });
