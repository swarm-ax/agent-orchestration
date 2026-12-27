import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import test, { mock } from "node:test";

import { runPorted, type Dispatch } from "../../slice-router/wire.ts";
import { resetWrite, writeGuard } from "../../slice-router/wrote.ts";
import { runOpsCommand } from "../ops/entry.ts";
import { runLedgerMutation } from "./entry.ts";
import { LEDGER_LOCK } from "./store.ts";

const now = ["--now", "2026-01-01T00:00:00+00:00"];
const commands = {
  log: ["--event", "friction", "--repo", "demo", "--ref", "fixture", "--note", "slow", ...now],
  usage: ["--from", "manual", "--run-id", "r1", "--role", "reviewer", ...now],
};

function inject(dir: string, ledger: string, mode: number, owner: string) {
  const inode = fs.statSync(ledger).ino;
  const uid = process.geteuid?.() ?? 0;
  for (const key of ["lstatSync", "statSync", "fstatSync"] as const) {
    const original = fs[key] as (...args: unknown[]) => fs.Stats | undefined;
    mock.method(fs, key, (...args: unknown[]) => {
      const info = original(...args);
      if (info === undefined) return info;
      if (args[0] === dir) info.mode = (info.mode & ~0o7777) | mode;
      if (info.ino === inode) {
        const foreign =
          owner === "foreign" || (owner === "race" && fs.existsSync(ledger + LEDGER_LOCK));
        info.uid = foreign ? uid + 1 : uid;
      }
      return info;
    });
  }
  syncBuiltinESMExports();
}

async function route(dir: string, command: keyof typeof commands) {
  const assetsPath = join(dir, "assets.yaml");
  const env = {
    HOME: dir,
    AO_ENGINE: "ts",
    AO_HOST_ID: "fixture",
    AGENT_ORCHESTRATION_ASSETS: assetsPath,
  };
  let output = "";
  let called = false;
  const dispatch: Dispatch = (name, args) => {
    called = true;
    const ctx = { cwd: dir, env, assetsPath, skillVersion: "1.0.0" };
    return name === "log" ? runLedgerMutation(name, args, ctx) : runOpsCommand(name, args, ctx);
  };
  const capture = (text: string) => {
    output += text;
  };
  const code = await runPorted([command, ...commands[command]], {
    native: false,
    node: true,
    cwd: dir,
    env,
    load: () => Promise.resolve(dispatch),
    stdout: capture,
    stderr: capture,
  });
  assert.ok(called);
  return { code, output };
}

for (const command of ["log", "usage"] as const) {
  for (const [owner, mode, defer] of [
    ["foreign", 0o1777, true],
    ["foreign", 0o1770, true],
    ["foreign", 0o1702, true],
    ["foreign", 0o1700, false],
    ["foreign", 0o770, false],
    ["own", 0o1777, false],
    ["race", 0o1777, true],
  ] as const) {
    await test(`${command} ${owner} ledger in mode ${mode.toString(8)}`, async () => {
      const dir = fs.mkdtempSync(join(fs.realpathSync(process.env.TMPDIR ?? "/tmp"), "sticky-"));
      try {
        const ledger = join(dir, "ledger.jsonl");
        fs.writeFileSync(ledger, "{}\n");
        fs.writeFileSync(
          join(dir, "assets.yaml"),
          "preferences:\n  ledger:\n    usage_enabled: true\n",
        );
        inject(dir, ledger, mode, owner);
        const result = await route(dir, command);
        if (defer) {
          assert.deepEqual(result, { code: undefined, output: "" });
          assert.equal(writeGuard([command]), undefined);
          assert.equal(fs.readFileSync(ledger, "utf8"), "{}\n");
          if (owner !== "race")
            assert.deepEqual(fs.readdirSync(dir).sort(), ["assets.yaml", "ledger.jsonl"]);
        } else {
          assert.equal(result.code, 0, result.output);
          assert.ok(fs.readFileSync(ledger, "utf8").length > 3);
        }
      } finally {
        mock.restoreAll();
        syncBuiltinESMExports();
        resetWrite();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  }
}
