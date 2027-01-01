import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { delimiter, join } from "node:path";
import test from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../tooling/process-timeout.fixture.ts";
import { pythonRegex } from "../parity/regex.ts";
import { argsOf, root } from "./escalate-harness.process.test.ts";

const id = pythonRegex('"idempotency_key":"[a-f0-9]{32}"', "g");

for (const shape of [
  "missing",
  "empty",
  "ledger directory",
  "lock directory",
  "outside Git",
  "prior escalations",
  "default ledger",
]) {
  void test(`escalate CLI matches Python with ${shape} ledger state`, (t) => {
    const dir = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "escalate-write-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const home = join(dir, "home");
    const bin = join(dir, "bin");
    const cwd = join(dir, "checkout");
    for (const folder of [home, bin, cwd]) mkdirSync(folder);
    const path = process.env.PATH ?? "";
    for (const command of ["git", "flock"]) {
      const found = path
        .split(delimiter)
        .map((folder) => join(folder, command))
        .find(existsSync);
      if (found !== undefined) symlinkSync(found, join(bin, command));
    }
    const assets = join(home, "assets.yaml");
    writeFileSync(assets, "version: 1\nproviders:\n  - id: codex\n    status: ok\n");
    writeFileSync(join(cwd, "AGENTS.md"), "## Orchestration\n- Repo-name: orchard\n");
    const defaultLedger = shape === "default ledger";
    const env = {
      HOME: home,
      ...(defaultLedger ? { AGENT_ORCHESTRATION_ASSETS: assets } : {}),
      TZ: "UTC",
      AO_HOST_ID: "1234567890abcdef1234567890abcdef",
      AO_LEDGER_CACHE: "0",
      AO_LEDGER_INDEX: "0",
    };
    if (shape !== "outside Git") {
      const init = spawnSync("git", ["init", "-q"], { cwd, env: { ...env, PATH: bin } });
      assert.equal(init.status, 0, init.stderr.toString());
    }
    const argv = [
      "escalate",
      ...argsOf({
        name: shape,
        flags: {
          "--available": "codex:gpt-6-2-sol",
          "--ref": shape === "prior escalations" ? "PR 7" : "PR-7",
        },
      }),
      ...(defaultLedger ? [] : ["--assets", assets, "--ledger", "escalations file.jsonl"]),
      "--now",
      "2026-11-20T21:00:00+02:00",
      "--repo-name",
      "orchard",
      "--full",
    ];
    const active = defaultLedger ? join(home, "ledger.jsonl") : join(cwd, "escalations file.jsonl");
    const activeLock = active + ".write.lock.sqlite";
    const run = (engine: boolean) => {
      for (const file of [active, activeLock]) rmSync(file, { recursive: true, force: true });
      if (shape === "empty") writeFileSync(active, "");
      if (shape === "prior escalations")
        writeFileSync(active, '{"event":"escalate","ref":"PR-7","role":"implementer"}\n'.repeat(2));
      if (shape === "ledger directory") mkdirSync(active);
      if (shape === "lock directory") mkdirSync(activeLock);
      const result = spawnSync(
        engine ? process.execPath : "python3",
        [
          join(root, engine ? "engine/src/cli.ts" : "skills/agent-orchestration/scripts/orch.py"),
          ...argv,
        ],
        {
          cwd,
          env: engine
            ? { ...env, PATH: bin, AO_ENGINE: "ts", AO_ALLOW_PYTHON: "0" }
            : { ...env, PATH: path, _AO_HANDED_OFF: "1" },
          encoding: "utf8",
          timeout: PROCESS_HANG_TIMEOUT_MS,
        },
      );
      assert.ifError(result.error);
      const bytes =
        shape === "ledger directory" || !existsSync(active)
          ? undefined
          : readFileSync(active, "utf8").replaceAll(id, '"idempotency_key":"<fresh>"');
      return { status: result.status, stdout: result.stdout, stderr: result.stderr, bytes };
    };
    const expected = run(false);
    const blocked = shape.endsWith(" directory");
    const status = shape === "prior escalations" ? 3 : blocked ? 1 : 0;
    assert.equal(expected.status, status, expected.stdout + expected.stderr);
    if (status === 0) assert.ok(expected.bytes?.includes('"event":"escalate"') === true);
    if (status === 3)
      assert.ok(expected.bytes?.includes('"signature":"cap:escalate:implementer"') === true);
    assert.deepEqual(run(true), expected);
  });
}

for (const flag of ["--assets", "--catalog", "--ledger"]) {
  for (const repeated of [false, true]) {
    const form = repeated ? "a replaced blank" : "a blank";
    void test(`escalate leaves ${form} ${flag} to Python's refusal and writes nothing`, (t) => {
      const home = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "escalate-blank-"));
      t.after(() => rmSync(home, { recursive: true, force: true }));
      const assets = join(home, "assets.yaml");
      writeFileSync(assets, "version: 1\nproviders:\n  - id: codex\n    status: ok\n");
      const valid = new Map([
        ["--assets", assets],
        ["--catalog", join(root, "skills/agent-orchestration/catalog.yaml")],
        ["--ledger", join(home, "ledger.jsonl")],
      ]);
      const argv = [
        join(root, "engine/src/cli.ts"),
        "escalate",
        ...argsOf({ name: flag, flags: { "--available": "codex:gpt-6-2-sol", "--ref": "PR-7" } }),
        "--assets",
        assets,
        "--ledger",
        join(home, "ledger.jsonl"),
        `${flag}=  `,
        ...(repeated ? [flag, valid.get(flag) ?? ""] : []),
      ];
      const result = spawnSync(process.execPath, argv, {
        cwd: home,
        env: { HOME: home, PATH: process.env.PATH, AO_ENGINE: "hybrid" },
        encoding: "utf8",
        timeout: PROCESS_HANG_TIMEOUT_MS,
      });
      assert.ifError(result.error);
      assert.equal(result.status, 1, result.stdout + result.stderr);
      assert.ok(result.stdout.includes(`error: ${flag} requires a non-empty path`), result.stdout);
      assert.equal(existsSync(join(home, "ledger.jsonl")), false);
    });
  }
}
