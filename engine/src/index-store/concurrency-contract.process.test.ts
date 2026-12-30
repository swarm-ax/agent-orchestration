// Pure TypeScript port of the uncovered real-path scenarios from tests/test_concurrency_contract.py
// (Part of #618, PR 5b prep). No Python subprocesses are spawned here.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { runRetroCommand } from "../commands-retro/entry.ts";
import { runBoard, runTick } from "../commands/board/entry.ts";
import { ledgerLines } from "../commands/ledger/reader.ts";

const LEDGER_LOCK = ".write.lock.sqlite";
const ORCH = new URL("../../../skills/agent-orchestration/scripts/orch.py", import.meta.url)
  .pathname;
const isHex64 = (value: string): boolean => {
  if (value.length !== 64) return false;
  for (let i = 0; i < value.length; i++) {
    if (!"0123456789abcdef".includes(value[i] ?? "")) return false;
  }
  return true;
};

const NOW = "2026-11-20T21:00:00Z";
const BASE_ROWS = 200;
const WRITERS = 4;
const READERS = 2;
const FLEETS = [3, 30, 100] as const;
const PLAN = `# Fixture plan

## Current state

Prose to preserve.

### Items

| ID | Item | State | PR / issue | Needs owner | Note | After | Updated |
| --- | --- | --- | --- | --- | --- | --- | --- |
| seed | Seed item | pending | | no | | | |

## Next steps

Keep this paragraph.
`;

const statusUrl = new URL("../commands/assets/entry.ts", import.meta.url).href;
const ledgerUrl = new URL("../commands/ledger/entry.ts", import.meta.url).href;
const opsUrl = new URL("../commands/ops/entry.ts", import.meta.url).href;
const plansUrl = new URL("../commands/plans/entry.ts", import.meta.url).href;
const storeUrl = new URL("../commands/ledger/store.ts", import.meta.url).href;
const readerUrl = new URL("../commands/ledger/reader.ts", import.meta.url).href;

const WRITER_CODE = `
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { runStatusCommand } from ${JSON.stringify(statusUrl)};
import { runLedgerMutation } from ${JSON.stringify(ledgerUrl)};
import { appendLocked, ROTATE_BYTES } from ${JSON.stringify(storeUrl)};
import { runOpsCommand } from ${JSON.stringify(opsUrl)};
import { runPlansItem } from ${JSON.stringify(plansUrl)};
const [index, assets, ledger, plan, now] = process.argv.slice(1);
const env = process.env;
const cwd = process.cwd();
const ctx = { cwd, env, skillVersion: "1.0.0", assetsPath: assets };
const check = (label, got) => {
  if (got.status !== "handled" || got.exitCode !== 0) {
    console.error(label, JSON.stringify(got));
    process.exit(1);
  }
};
const hasShared = () =>
  readFileSync(ledger, "utf8")
    .split("\\n")
    .some((line) => {
      if (line === "") return false;
      const row = JSON.parse(line);
      return row.event === "select" && row.repo === "fixture-0" && row.ref === "shared";
    });
process.stdout.write("ready\\n");
await new Promise((resolve) => process.stdin.once("data", resolve));
const baseLog = ["--event", "select", "--repo", "fixture-0", "--role", "implementer", "--provider", "fixture", "--model", "fixture-model", "--effort", "medium", "--complexity", "standard", "--risk", "low", "--now", now];
check("log-writer", runLedgerMutation("log", [...baseLog, "--ref", "writer-" + index], ctx));
if (index === "0") process.stdout.write("wrote\\n");
appendLocked(ledger, true, () =>
  hasShared()
    ? undefined
    : JSON.stringify({
        event: "select",
        repo: "fixture-0",
        ref: "shared",
        ts: now,
        role: "implementer",
        provider: "fixture",
        model: "fixture-model",
        effort: "medium",
        complexity: "standard",
        risk: "low",
        skill_version: "1.0.0",
        host_id: env.AO_HOST_ID,
        idempotency_key: randomUUID(),
      }) + "\\n",
  undefined, ROTATE_BYTES,
);
check("usage", runOpsCommand("usage", ["--from", "manual", "--run-id", "shared-usage", "--role", "implementer", "--assets", assets, "--ledger", ledger, "--now", now], ctx));
check("item", runPlansItem([plan, "Writer " + index, "--new", "--now", now], { cwd, repoRoot: cwd, assetsPath: assets, env }));
check("status", runStatusCommand(["fixture-" + index, "low", "--assets", assets, "--now", now], { env, home: env.HOME }));
`;

const READER_CODE = `
import { readFileSync } from "node:fs";
import { ledgerLines } from ${JSON.stringify(readerUrl)};
const [assets, ledger, plan] = process.argv.slice(1);
process.stdout.write("ready\\n");
await new Promise((resolve) => process.stdin.once("data", resolve));
const snapshots = [];
for (let pass = 0; pass < 2; pass++) {
  const refs = [];
  const usage = [];
  for (const line of ledgerLines(ledger)) {
    if (line.text === "") continue;
    const row = JSON.parse(line.text);
    if (row.event === "select" && typeof row.ref === "string" && row.ref.startsWith("writer-")) {
      refs.push(row.ref);
    } else if (row.event === "usage" && typeof row.run_key === "string") {
      usage.push(row.run_key);
    }
  }
  const assetsText = readFileSync(assets, "utf8");
  const planText = readFileSync(plan, "utf8");
  snapshots.push({
    refs,
    usage,
    versionLine: assetsText.includes("version: 1"),
    prosePreserved: planText.includes("Keep this paragraph."),
  });
}
process.stdout.write(JSON.stringify(snapshots) + "\\n");
`;

function sandbox(t: TestContext): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ao-concurrency-ts-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function seedRow(index: number): Record<string, unknown> {
  const base: Record<string, unknown> = {
    event: "select",
    repo: `fixture-${index % Math.max(...FLEETS)}`,
    ref: `seed-${index}`,
    ts: NOW,
    role: "implementer",
    provider: "fixture",
    model: "fixture-model",
    effort: "medium",
    complexity: "standard",
    risk: "low",
  };
  if (index % 32 === 0) {
    base.event = "usage";
    base.run_key = base.ref;
    base.input_tokens = 400;
    base.output_tokens = 80;
  }
  return base;
}

function writeSeedRows(path: string, count: number): void {
  const lines = Array.from({ length: count }, (_, index) => JSON.stringify(seedRow(index)));
  writeFileSync(path, lines.join("\n") + "\n");
}

function boardText(dir: string, assets: string, env: NodeJS.ProcessEnv): string {
  const got = runBoard(["--full", "--now", NOW], {
    cwd: dir,
    home: dir,
    assetsPath: assets,
    env,
  });
  assert.equal(got.status, "handled", got.status === "defer" ? got.reason : "");
  assert.equal(got.exitCode, 0, got.stderr + got.stdout);
  return got.stdout;
}

function waitLine(child: ReturnType<typeof spawn>, expected: string, label: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let buf = "";
    const cleanup = () => {
      child.stdout?.off("data", onData);
      child.off("exit", onExit);
      child.off("error", onError);
    };
    const onData = (chunk: Buffer | string) => {
      buf += String(chunk);
      if (buf.includes(expected)) {
        cleanup();
        resolve();
      }
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      cleanup();
      reject(new Error(`${label} exited before ${expected.trim()} (${code}, ${signal})`));
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    child.stdout?.on("data", onData);
    child.once("exit", onExit);
    child.once("error", onError);
  });
}

function assertMixedLedger(ledger: string): { expectedWriterRefs: Set<string>; usageKey: string } {
  const rows = [...ledgerLines(ledger)]
    .map((line) => line.text)
    .filter((text) => text !== "")
    .map((text) => JSON.parse(text) as Record<string, unknown>);
  assert.deepEqual(
    rows.slice(0, BASE_ROWS).map((entry) => entry.ref),
    Array.from({ length: BASE_ROWS }, (_, index) => `seed-${index}`),
  );
  const appended = rows.slice(BASE_ROWS);
  const selectAppended = appended.filter((entry) => entry.event === "select");
  const usageAppended = appended.filter((entry) => entry.event === "usage");
  assert.deepEqual(new Set(selectAppended.map((entry) => entry.skill_version)), new Set(["1.0.0"]));
  assert.equal(usageAppended.length, 1);
  assert.equal(typeof usageAppended[0]?.skill_version, "string");
  assert.notEqual(usageAppended[0]?.skill_version, "");
  assert.deepEqual(new Set(appended.map((entry) => entry.host_id)), new Set(["host-ts"]));
  const idempotencyKeys = appended.map((entry) => entry.idempotency_key);
  assert.equal(new Set(idempotencyKeys).size, appended.length);

  const expectedWriterRefs = new Set(Array.from({ length: WRITERS }, (_, i) => `writer-${i}`));
  const writerRows = selectAppended.filter(
    (entry) => typeof entry.ref === "string" && entry.ref.startsWith("writer-"),
  );
  const sharedRows = selectAppended.filter((entry) => entry.ref === "shared");
  assert.deepEqual(new Set(writerRows.map((entry) => entry.ref)), expectedWriterRefs);
  assert.equal(writerRows.length, WRITERS);
  assert.equal(sharedRows.length, 1, `expected 1 shared select row, got ${sharedRows.length}`);
  assert.equal(rows.length, BASE_ROWS + WRITERS + 2);
  const usageKey = typeof usageAppended[0]?.run_key === "string" ? usageAppended[0].run_key : "";
  assert.equal(isHex64(usageKey), true, usageKey);
  return { expectedWriterRefs, usageKey };
}

function assertReaderSnapshots(
  readerOut: Array<() => string>,
  expectedWriterRefs: Set<string>,
  usageKey: string,
): void {
  const allowedUsage = new Set([
    usageKey,
    ...Array.from({ length: Math.ceil(BASE_ROWS / 32) }, (_, i) => `seed-${i * 32}`),
  ]);
  for (const [readerIndex, getOut] of readerOut.entries()) {
    const raw = getOut();
    const line = (raw.startsWith("ready\n") ? raw.slice(6) : raw).trim();
    const snapshots = JSON.parse(line) as Array<{
      refs: string[];
      usage: string[];
      versionLine: boolean;
      prosePreserved: boolean;
    }>;
    assert.equal(snapshots.length, 2);
    const [before, after] = snapshots;
    assert.ok(before !== undefined && after !== undefined);
    assert.deepEqual(after.refs.slice(0, before.refs.length), before.refs);
    if (readerIndex === 1) {
      assert.ok(before.refs.includes("writer-0"), "reader-1 did not observe confirmed writer-0");
    }
    for (const snap of snapshots) {
      assert.equal(snap.refs.length, new Set(snap.refs).size);
      for (const ref of snap.refs) assert.ok(expectedWriterRefs.has(ref), ref);
      for (const key of snap.usage) assert.ok(allowedUsage.has(key), key);
      assert.equal(snap.versionLine, true);
      assert.equal(snap.prosePreserved, true);
    }
  }
}

await test("mixed TS writers and readers preserve ledger, usage, plan items, and assets status", async (t) => {
  const dir = sandbox(t);
  const assets = join(dir, "assets.yaml");
  const ledger = join(dir, "ledger.jsonl");
  const plansDir = join(dir, "plans");
  const plan = join(plansDir, "fixture-0.md");
  mkdirSync(plansDir, { recursive: true });
  writeFileSync(plan, PLAN);
  const providers = Array.from(
    { length: WRITERS },
    (_, i) => `  - id: fixture-${i}\n    status: ok`,
  ).join("\n");
  writeFileSync(
    assets,
    `version: 1\npreferences:\n  ledger:\n    usage_enabled: true\nproviders:\n${providers}\n`,
  );
  writeSeedRows(ledger, BASE_ROWS);

  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: dir,
    AGENT_ORCHESTRATION_ASSETS: assets,
    AO_HOST_ID: "host-ts",
    _AO_HANDED_OFF: "1",
  };
  const spawnChild = (code: string, args: string[]) =>
    spawn(process.execPath, ["--input-type=module", "-e", code, "--", ...args], {
      cwd: dir,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });

  const writers = Array.from({ length: WRITERS }, (_, index) =>
    spawnChild(WRITER_CODE, [String(index), assets, ledger, plan, NOW]),
  );
  const readers = Array.from({ length: READERS }, () =>
    spawnChild(READER_CODE, [assets, ledger, plan]),
  );
  const children = [...writers, ...readers];
  t.after(() => {
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      child.stdin.destroy();
    }
  });
  const stderrs = children.map((child) => {
    let text = "";
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      text += chunk;
    });
    return () => text;
  });
  const readerOut = readers.map((child) => {
    let text = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      text += chunk;
    });
    return () => text;
  });
  const exits = Promise.all(children.map((child) => once(child, "exit")));

  const writer0 = writers[0];
  const reader0 = readers[0];
  const reader1 = readers[1];
  assert.ok(writer0 !== undefined && reader0 !== undefined && reader1 !== undefined);
  await Promise.all(children.map((child, at) => waitLine(child, "ready\n", `child-${at}`)));
  const writer0Wrote = waitLine(writer0, "wrote\n", "writer-0");
  for (const child of [...writers, reader0]) child.stdin.end("go\n");
  // Ensure reader-1 observes at least one confirmed write (writer-0).
  await writer0Wrote;
  reader1.stdin.end("go\n");

  const results = await exits;
  for (const [at, status] of results.entries()) {
    assert.deepEqual(status, [0, null], `child ${at} stderr: ${stderrs[at]?.()}`);
  }

  const { expectedWriterRefs, usageKey } = assertMixedLedger(ledger);

  const planText = readFileSync(plan, "utf8");
  assert.ok(planText.includes("Keep this paragraph."));
  for (const label of ["Seed item", ...Array.from({ length: WRITERS }, (_, i) => `Writer ${i}`)]) {
    assert.ok(planText.includes(`| ${label} |`), `missing plan item ${label}`);
  }
  const boardOut = boardText(dir, assets, {
    PATH: process.env.PATH,
    HOME: dir,
    AGENT_ORCHESTRATION_ASSETS: assets,
    _AO_HANDED_OFF: "1",
  });
  assert.ok(boardOut.includes("fixture-0"), boardOut);

  const assetsText = readFileSync(assets, "utf8");
  for (let i = 0; i < WRITERS; i++) {
    const marker = `id: fixture-${i}\n`;
    const at = assetsText.indexOf(marker);
    assert.ok(at >= 0, `missing provider fixture-${i}`);
    const nextLine = assetsText.slice(at + marker.length).split("\n", 1)[0] ?? "";
    assert.equal(nextLine.trim(), "status: low", `unexpected status for fixture-${i}: ${nextLine}`);
  }

  assertReaderSnapshots(readerOut, expectedWriterRefs, usageKey);

  for (const lockName of [
    `ledger.jsonl${LEDGER_LOCK}`,
    "assets.yaml.lock.sqlite",
    join("plans", "fixture-0.md.items.lock.sqlite"),
  ]) {
    const lockPath = join(dir, lockName);
    assert.equal(existsSync(lockPath), true, `missing lock ${lockName}`);
    assert.equal(lstatSync(lockPath).mode & 0o077, 0, `lock ${lockName} not private`);
  }
});

await test("TS board, tick, and retro-check read growing repository fleets", (t) => {
  const dir = sandbox(t);
  const assets = join(dir, "assets.yaml");
  const ledger = join(dir, "ledger.jsonl");
  const plansDir = join(dir, "plans");
  const snapshot = join(dir, "snapshot.json");
  mkdirSync(plansDir, { recursive: true });
  writeFileSync(assets, "version: 1\nproviders: []\n");
  writeFileSync(snapshot, '{"threads": []}');
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: dir,
    AGENT_ORCHESTRATION_ASSETS: assets,
    _AO_HANDED_OFF: "1",
  };

  let previous = 0;
  for (const count of FLEETS) {
    for (let index = previous; index < count; index++) {
      const slug = `fixture-${index}`;
      const planText = PLAN.replace(
        "## Current state",
        `- Repo: fixture/${slug}\n- Owner thread: owner-${index}\n\n## Current state`,
      ).replace("| pending |", "| in progress |");
      writeFileSync(join(plansDir, `${slug}.md`), planText);
    }

    if (previous === 0) {
      const boardOut = boardText(dir, assets, {
        PATH: process.env.PATH,
        HOME: dir,
        AGENT_ORCHESTRATION_ASSETS: assets,
        _AO_HANDED_OFF: "1",
      });
      for (let i = 0; i < count; i++) {
        assert.ok(boardOut.includes(`fixture-${i}`), `board missing fixture-${i}`);
      }
    }

    const ledgerAppend = Array.from({ length: count - previous }, (_, offset) => {
      const index = previous + offset;
      return (
        JSON.stringify({
          ...seedRow(index),
          repo: `fixture-${index}`,
          ref: `retro-${index}`,
          event: "friction",
          severity: "P2",
          category: "navigation",
          signature: "gate:slow:check",
        }) + "\n"
      );
    }).join("");
    writeFileSync(ledger, ledgerAppend, { flag: "a" });
    previous = count;

    // With friction rows present, TS board ranks the backlog over the whole fleet, as Python does.
    // The earlier tick's conversation alerts add recovery steps, which defer: drop them first.
    rmSync(join(plansDir, ".conversations.tick.json"), { force: true });
    const ranked = boardText(dir, assets, env);
    const python = spawnSync("python3", ["-I", ORCH, "board", "--full", "--now", NOW], {
      cwd: dir,
      encoding: "utf8",
      env: { ...env, PYTHONDONTWRITEBYTECODE: "1" },
    });
    assert.equal(python.status, 0, python.stderr);
    assert.equal(ranked, python.stdout);
    assert.ok(ranked.includes(`recurring: gate:slow:check | ${count} occurrence(s)`), ranked);
    assert.ok(ranked.includes("file an issue for gate:slow:check"), ranked);
    for (let i = 0; i < count; i++) {
      assert.ok(ranked.includes(`fixture-${i}`), `board missing fixture-${i}`);
    }

    const tick = runTick(["--snapshot", snapshot, "--now", NOW], {
      cwd: dir,
      home: dir,
      assetsPath: assets,
      env,
    });
    assert.equal(tick.status, "handled", tick.status === "defer" ? tick.reason : "");
    assert.equal(tick.exitCode, 0, tick.stderr + tick.stdout);
    assert.ok(tick.stdout.includes(`conversations: ${count} no-thread`), tick.stdout);
    assert.deepEqual(
      runBoard(["--full", "--now", NOW], { cwd: dir, home: dir, assetsPath: assets, env }),
      {
        status: "defer",
        reason: "conversation recovery needs Python",
      },
    );

    // Non-sandbox retro-check with assets.yaml present currently defers to Python.
    const retro = runRetroCommand("retro-check", ["--repo", `fixture-${count - 1}`], {
      cwd: dir,
      assetsPath: assets,
      env,
    });
    assert.deepEqual(retro, { status: "defer", reason: "assets present or unreadable" });
  }
});
