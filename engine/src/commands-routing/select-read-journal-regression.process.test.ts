import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs, { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { resetWrite, writeGuard } from "../slice-router/wrote.ts";
import { loadSelectHost, selectHold, runSelect, type RoutingEnv } from "./entry.ts";

const REVIEW_ARGS =
  "--role reviewer --implementer claude-opus-5-5 --complexity standard --risk low --available claude:claude-opus-5-5,codex:gpt-6-2-sol".split(
    " ",
  );
const PULL = "github.com/acme/orchard#7";
const jsonLine = (row: Record<string, unknown>): string => `${JSON.stringify(row)}\n`;
const provenRound = (
  at: number,
  num = 7,
  runId = `run-${at}0`,
  extra: Record<string, unknown> = {},
): Record<string, unknown> => ({
  event: "review-round",
  ts: `2026-03-01T1${at}:00:00+00:00`,
  repo: "orchard",
  ref: `github.com/acme/orchard#${num}`,
  run_id: runId,
  ref_identity: {
    version: 1,
    authority: "github.com",
    repo_path: "acme/orchard",
    kind: "pr",
    item_id: String(num),
    proof: { fetch: "github.com/acme/orchard" },
  },
  round: at + 1,
  outcome: "findings",
  ...extra,
});

type Box = { root: string; work: string; ledger: string; env: RoutingEnv };
function createBox(setup: { rawLedger: string }): Box {
  const root = mkdtempSync(join(tmpdir(), "select-journal-"));
  const home = join(root, "home");
  const work = join(root, "work");
  mkdirSync(join(home, "plans"), { recursive: true });
  mkdirSync(work, { recursive: true });
  const assetsPath = join(home, "assets.yaml");
  writeFileSync(
    assetsPath,
    "version: 1\nproviders:\n  - id: claude\n    status: ok\n  - id: codex\n    status: ok\n",
  );
  const ledger = join(home, "ledger.jsonl");
  writeFileSync(ledger, setup.rawLedger);
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    XDG_CONFIG_HOME: join(home, "config"),
    XDG_STATE_HOME: join(home, "state"),
    XDG_CACHE_HOME: join(home, "cache"),
    AGENT_ORCHESTRATION_ASSETS: assetsPath,
    LANG: "C.UTF-8",
    PYTHONDONTWRITEBYTECODE: "1",
    AO_HOST_ID: "test-host",
    GIT_CONFIG_NOSYSTEM: "1",
  };
  for (const args of [
    ["init", "-q"],
    ["remote", "add", "origin", "https://github.com/acme/orchard.git"],
  ]) {
    const result = spawnSync("git", args, { cwd: work, env, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  }
  writeFileSync(join(work, "AGENTS.md"), "## Orchestration\n\n- Repo-name: orchard\n");
  return { root, work, ledger, env: { cwd: work, assetsPath, repoRoot: work, env } };
}

const argv = [...REVIEW_ARGS, "--ref", PULL, "--run-id", "auto"];
const orch = join(import.meta.dirname, "../../../skills/agent-orchestration/scripts/orch.py");

function pythonHolds(b: Box) {
  const before = readFileSync(b.ledger, "utf8");
  const result = spawnSync("python3", ["-I", orch, "select", ...argv], {
    cwd: b.work,
    env: b.env.env,
    encoding: "utf8",
    timeout: 60_000,
  });
  assert.equal(result.status, 3, `Python: ${result.stdout} ${result.stderr}`);
  assert.ok(result.stdout.includes("review-round --cap"));

  assert.equal(readFileSync(b.ledger, "utf8"), before);
  return { kind: "handled", exitCode: 3, stdout: result.stdout, stderr: result.stderr };
}

function underLock(b: Box, oracle: ReturnType<typeof pythonHolds>, mutate: () => void): void {
  let expectedLedger = "";
  const originalExec = Object.getOwnPropertyDescriptor(DatabaseSync.prototype, "exec")
    ?.value as DatabaseSync["exec"];
  let armed = false;
  let mutated = false;
  DatabaseSync.prototype.exec = function (sql: string) {
    const result = originalExec.call(this, sql);
    if (armed && !mutated && sql.trim().toUpperCase() === "BEGIN IMMEDIATE") {
      mutated = true;
      mutate();
      expectedLedger = readFileSync(b.ledger, "utf8");
    }
    return result;
  };
  try {
    resetWrite();
    const result = runSelect(argv, {
      ...b.env,
      selectHooks: {
        beforeLock: () => {
          armed = true;
        },
      },
    });
    assert.equal(mutated, true, "mutation must occur under the lock");
    const after = readFileSync(b.ledger, "utf8");
    const receipt = after
      .split("\n")
      .filter(Boolean)
      .some((line) => (JSON.parse(line) as Record<string, unknown>).event === "select-receipt");
    const wrote = writeGuard(["select", ...argv]) !== undefined;
    assert.equal(after, expectedLedger, "Python holds: ledger must remain unchanged");
    assert.equal(receipt, false, "Python holds: no select-receipt may be written");
    assert.equal(wrote, false, "Python holds: engine must not write");
    if (result.kind !== "defer") assert.deepEqual(result, oracle);
  } finally {
    DatabaseSync.prototype.exec = originalExec;
  }
}

await test("E3 select rejects an in-place ledger prefix rewrite followed by an append", () => {
  const after = [0, 1, 2].map((i) => jsonLine(provenRound(i))).join("");
  const pad = jsonLine({
    event: "usage",
    x: " ".repeat(after.length - jsonLine({ event: "usage", x: "" }).length),
  });
  const finalLedger = after + jsonLine({ event: "usage" });
  const b = createBox({ rawLedger: pad });
  try {
    writeFileSync(b.ledger, finalLedger);
    const oracle = pythonHolds(b);
    writeFileSync(b.ledger, pad);
    const inode = statSync(b.ledger).ino;
    underLock(b, oracle, () => {
      writeFileSync(b.ledger, finalLedger);
      assert.equal(statSync(b.ledger).ino, inode);
    });
  } finally {
    rmSync(b.root, { recursive: true, force: true });
  }
});

await test("E3 select rejects policy changes between first check and policy read", () => {
  const b = createBox({ rawLedger: jsonLine(provenRound(0)) });
  const path = join(b.work, "AGENTS.md");
  const line = '- Review-options: {"max_rounds":1}\n';
  const policy = readFileSync(path, "utf8") + line;
  writeFileSync(path, policy);
  const oracle = pythonHolds(b);
  const restore = onFirstProbe(path, () => writeFileSync(path, policy.replace(line, "")));
  try {
    underLock(b, oracle, () => writeFileSync(path, policy));
  } finally {
    restore();
    rmSync(b.root, { recursive: true, force: true });
  }
});

await test("the cap consumes the policy captured before ranking even if the file is restored", () => {
  const box = createBox({ rawLedger: jsonLine(provenRound(0)) });
  try {
    const path = join(box.work, "AGENTS.md");
    const plain = readFileSync(path, "utf8");
    const capped = plain + '- Review-options: {"max_rounds":1}\n';
    writeFileSync(path, capped);
    const host = loadSelectHost(box.env);
    writeFileSync(path, plain);
    const result = selectHold({ ref: PULL }, host, box.env);
    writeFileSync(path, capped);
    assert.equal(result.hold?.includes("review-round --cap"), true);
  } finally {
    rmSync(box.root, { recursive: true, force: true });
  }
});

await test("the active ledger decoder keeps UTF-8 split across scanner chunks", () => {
  const prefix = '{"event":"select","note":"';
  const note = "x".repeat(65535 - prefix.length) + "🌳";
  const box = createBox({
    rawLedger: jsonLine({ event: "select", note }) + jsonLine({ event: "complete" }),
  });
  try {
    const host = loadSelectHost(box.env);
    assert.equal(host.rows.length, 2);
    assert.ok(host.rows[0]?.note === note);
    assert.equal(host.journal.verify(), true);
  } finally {
    rmSync(box.root, { recursive: true, force: true });
  }
});

await test("concurrent growth during the initial scan uses the bounded retry", () => {
  const box = createBox({ rawLedger: "" });
  const read = fs.readSync;
  let appended = false;
  let reloads = 0;
  try {
    fs.readSync = ((...args: Parameters<typeof read>) => {
      const n = read(...args);
      if (!appended && n === 0 && new Error().stack?.includes("readActiveChunks") === true) {
        appended = true;
        writeFileSync(box.ledger, jsonLine({ event: "usage" }));
      }
      return n;
    }) as typeof fs.readSync;
    syncBuiltinESMExports();
    const result = runSelect(argv, {
      ...box.env,
      selectHooks: {
        onReload: () => {
          reloads++;
        },
      },
    });
    assert.equal(appended, true);
    assert.equal(reloads, 1);
    assert.equal(result.kind, "handled");
    assert.equal(result.exitCode, 0);
  } finally {
    fs.readSync = read;
    syncBuiltinESMExports();
    rmSync(box.root, { recursive: true, force: true });
  }
});

function onFirstProbe(path: string, change: () => void) {
  const original = fs.lstatSync;
  let changed = false;
  fs.lstatSync = new Proxy(original, {
    apply(target, self, args: unknown[]) {
      if (!changed && args[0] === path && new Error().stack?.includes("probeFile") === true) {
        changed = true;
        change();
      }
      return Reflect.apply(target, self, args) as unknown;
    },
  });
  syncBuiltinESMExports();
  return () => {
    fs.lstatSync = original;
    syncBuiltinESMExports();
    assert.equal(changed, true);
  };
}

for (const input of ["policy", "offers"])
  await test(`select cannot use stale ${input} before the journal's first probe`, () => {
    const box = createBox({ rawLedger: "" });
    const policy = input === "policy";
    const file = join(box.work, policy ? "AGENTS.md" : "offers.txt");
    const args = [...argv];
    if (!policy) {
      const index = args.indexOf("--available") + 1;
      writeFileSync(file, args[index] ?? "");
      args[index] = "@" + file;
    }
    const restore = onFirstProbe(file, () =>
      writeFileSync(
        file,
        policy
          ? '## Orchestration\n\n- Repo-name: orchard\n- Board: {"state_prefixes":{"needs-owner":["decide"]}}\n'
          : "",
      ),
    );
    try {
      resetWrite();
      const result = runSelect(args, box.env);
      assert.ok(result.kind === "defer" || result.exitCode !== 0);
      assert.equal(statSync(box.ledger).size, 0);
      assert.equal(writeGuard(["select", ...args]), undefined);
    } finally {
      rmSync(box.root, { recursive: true, force: true });
      restore();
    }
  });
