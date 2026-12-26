import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";

import { runBoardCommand } from "../commands/board/board.ts";
import { deferHealthNote } from "../commands/board/health.ts";
import { runCheck } from "../commands/ops/check.ts";
import { assessDeferHealth, formatDeferHealth, readDeferHealth } from "./defer-health.ts";
import { runPorted, type Dispatch } from "./wire.ts";

const shadowCounts = resolve("tooling", "shadow-counts.ts");

function withTempDir(fn: (dir: string) => void | Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "ao-defer-health-"));
  return Promise.resolve(fn(dir)).finally(() => {
    rmSync(dir, { recursive: true, force: true });
  });
}

function writeCalls(
  stateHome: string,
  day: string,
  rows: readonly Record<string, unknown>[],
): string {
  const dir = join(stateHome, "agent-orchestration", "engine-calls");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `engine-calls-${day}.jsonl`);
  writeFileSync(file, rows.map((row) => JSON.stringify(row)).join("\n") + "\n", { mode: 0o600 });
  return file;
}

const NOW = Date.parse("2026-12-26T12:00:00.000Z");
const AT = "2026-12-26T11:30:00.000Z";
const OLD = "2026-12-25T11:00:00.000Z";

const nativeRow = (command: string, at = AT, flags: string[] = []) => ({
  v: 1,
  at,
  command,
  flags,
  stage: 1,
  exit: 0,
  ms: 5,
});

const deferRow = (command: string, defer: string, at = AT, flags: string[] = []) => ({
  v: 1,
  at,
  command,
  flags,
  stage: 1,
  defer,
  ms: 5,
});

await test("assessDeferHealth: healthy, absent, and below-threshold produce no triggers and 0 bytes", () => {
  const healthy = [
    ...Array.from({ length: 16 }, () => nativeRow("check")),
    ...Array.from({ length: 4 }, () => deferRow("check", "flag needs argparse")),
    // Below volume threshold (< 20 calls, O < 5)
    ...Array.from({ length: 10 }, () => deferRow("item", "flag needs argparse")),
    ...Array.from({ length: 4 }, () => deferRow("item", "other")),
  ];
  const stats = assessDeferHealth(healthy, { now: NOW });
  assert.equal(formatDeferHealth(stats), "");
});

await test("assessDeferHealth: degraded triggers on <80% native (>=20 calls) or handler failed", () => {
  const rows = [
    ...Array.from({ length: 15 }, () => nativeRow("dispatch-check")),
    ...Array.from({ length: 5 }, () => deferRow("dispatch-check", "flag needs argparse")),
    ...Array.from({ length: 19 }, () => nativeRow("log")),
    deferRow("log", "handler failed"),
  ];
  const stats = assessDeferHealth(rows, { now: NOW });
  const dc = stats.find((s) => s.command === "dispatch-check");
  const log = stats.find((s) => s.command === "log");
  assert.ok(dc);
  assert.ok(log);
  assert.equal(dc.degraded, true);
  assert.equal(dc.otherBlind, false);
  assert.equal(log.degraded, true);
  assert.equal(log.handlerFailed, 1);

  const text = formatDeferHealth(stats);
  assert.equal(
    text.includes(
      "note: released engine command dispatch-check answered only 15/20 (75%) in 24h (top defer: flag needs argparse=5)",
    ),
    true,
    text,
  );
  assert.equal(
    text.includes(
      "action: run node engine/tooling/shadow-counts.ts --released, or pin Python via preferences.runtime.slice_overrides.dispatch-check: python",
    ),
    true,
    text,
  );
  assert.equal(
    text.includes("note: released engine command log answered only 19/20 (95%) in 24h"),
    true,
    text,
  );
});

await test("assessDeferHealth: other_blind triggers on O >= 5 and O/T >= 5%, folding into degraded when both hold", () => {
  const rows = [
    // Only other_blind: 95 native + 5 other = 95% native, 5/100 = 5% other
    ...Array.from({ length: 95 }, () => nativeRow("check")),
    ...Array.from({ length: 5 }, () => deferRow("check", "other")),
    // Both degraded and other_blind: 10 native + 6 other + 4 argparse = 50% native, 6/20 = 30% other
    ...Array.from({ length: 10 }, () => nativeRow("item")),
    ...Array.from({ length: 6 }, () => deferRow("item", "other")),
    ...Array.from({ length: 4 }, () => deferRow("item", "flag needs argparse")),
  ];
  const stats = assessDeferHealth(rows, { now: NOW });
  const check = stats.find((s) => s.command === "check");
  const item = stats.find((s) => s.command === "item");
  assert.ok(check);
  assert.ok(item);
  assert.equal(check.degraded, false);
  assert.equal(check.otherBlind, true);
  assert.equal(item.degraded, true);
  assert.equal(item.otherBlind, true);

  const text = formatDeferHealth(stats);
  assert.equal(
    text.includes(
      'note: released engine command check recorded 5/100 (5%) defers as "other" in 24h',
    ),
    true,
    text,
  );
  assert.equal(
    text.includes(
      "action: run pnpm --dir engine exec node src/slice-router/record-reasons.test.ts --refresh and inspect with node engine/tooling/shadow-counts.ts --released",
    ),
    true,
    text,
  );
  // item should have only ONE note: line with other=6/20 folded in
  const itemNotes = text.split("\n").filter((line) => line.includes("command item "));
  assert.equal(itemNotes.length, 1);
  assert.equal((itemNotes[0] ?? "").includes("other=6/20"), true, itemNotes[0]);
});

await test("assessDeferHealth: excludes non-PROVEN, --help/-h/--self-check, by-design defers, and >24h rows", () => {
  const rows = [
    // Non-PROVEN command
    ...Array.from({ length: 25 }, () => deferRow("classify", "other")),
    // --help / -h / --self-check excluded
    ...Array.from({ length: 25 }, () => deferRow("check", "other", AT, ["--help"])),
    ...Array.from({ length: 25 }, () => deferRow("check", "other", AT, ["-h"])),
    ...Array.from({ length: 25 }, () => deferRow("check", "other", AT, ["--self-check"])),
    // By-design defers excluded
    ...Array.from({ length: 25 }, () => deferRow("check", "stage not approved")),
    ...Array.from({ length: 25 }, () => deferRow("check", "form not proven")),
    ...Array.from({ length: 25 }, () => deferRow("check", "explicit override")),
    // Older than 24h excluded
    ...Array.from({ length: 25 }, () => deferRow("check", "other", OLD)),
  ];
  const stats = assessDeferHealth(rows, { now: NOW });
  assert.equal(formatDeferHealth(stats), "");
});

await test("readDeferHealth and deferHealthNote return empty when engine-calls/ is absent", async () => {
  await withTempDir((dir) => {
    const env = { HOME: dir, XDG_STATE_HOME: join(dir, "state") };
    assert.deepEqual(readDeferHealth(env, { now: NOW }), []);
    assert.equal(deferHealthNote(env, { now: NOW }), "");
  });
});

await test("_AO_RELEASED=1 records calls only when state dir already exists, honoring AO_ENGINE_RECORD=0", async () => {
  await withTempDir(async (dir) => {
    const state = join(dir, "state");
    const dispatch: Dispatch = () => ({
      status: "handled",
      exitCode: 0,
      stdout: "ok\n",
      stderr: "",
    });
    const baseOpts = {
      native: false,
      node: true,
      read: () => undefined,
      load: () => Promise.resolve(dispatch),
      stdout: () => {},
      stderr: () => {},
    };

    // 1. State dir does not exist -> does not create it
    await runPorted(["check"], {
      ...baseOpts,
      env: { HOME: dir, XDG_STATE_HOME: state, _AO_RELEASED: "1" },
    });
    assert.equal(existsSync(join(state, "agent-orchestration")), false);

    // 2. State dir exists, AO_ENGINE_RECORD=0 -> does not record
    mkdirSync(join(state, "agent-orchestration"), { recursive: true, mode: 0o700 });
    await runPorted(["check"], {
      ...baseOpts,
      env: { HOME: dir, XDG_STATE_HOME: state, _AO_RELEASED: "1", AO_ENGINE_RECORD: "0" },
    });
    assert.equal(existsSync(join(state, "agent-orchestration", "engine-calls")), false);

    // 3. State dir exists -> records call
    await runPorted(["check"], {
      ...baseOpts,
      env: { HOME: dir, XDG_STATE_HOME: state, _AO_RELEASED: "1" },
    });
    const callsDir = join(state, "agent-orchestration", "engine-calls");
    assert.equal(existsSync(callsDir), true);
    const files = readdirSync(callsDir).filter((f) => f.endsWith(".jsonl"));
    assert.equal(files.length, 1);
    const recorded = JSON.parse(readFileSync(join(callsDir, files[0] ?? ""), "utf8").trim()) as {
      command?: string;
      exit?: number;
    };
    assert.deepEqual([recorded.command, recorded.exit], ["check", 0]);
  });
});

await test("board and check surface defer-health advisory on stderr only when triggered, never changing exit code", async () => {
  await withTempDir((dir) => {
    const state = join(dir, "state");
    const assetsPath = join(dir, "assets.yaml");
    const env = { HOME: dir, XDG_STATE_HOME: state, AO_ASSETS: assetsPath };

    // Board with no engine-calls/ -> 0 bytes stderr
    const cleanBoard = runBoardCommand([], { cwd: dir, home: dir, assetsPath, env });
    assert.equal(cleanBoard.kind, "handled");
    assert.equal(cleanBoard.exitCode, 0);
    assert.equal(cleanBoard.stderr, "");

    // Write degraded rows for dispatch-check
    const today = new Date().toISOString().slice(0, 10);
    const nowIso = new Date().toISOString();
    writeCalls(state, today, [
      ...Array.from({ length: 10 }, () => nativeRow("dispatch-check", nowIso)),
      ...Array.from({ length: 10 }, () =>
        deferRow("dispatch-check", "flag needs argparse", nowIso),
      ),
    ]);

    const degradedBoard = runBoardCommand([], { cwd: dir, home: dir, assetsPath, env });
    assert.equal(degradedBoard.kind, "handled");
    assert.equal(degradedBoard.exitCode, 0);
    assert.equal(degradedBoard.stdout, cleanBoard.stdout);
    assert.equal(
      degradedBoard.stderr.includes(
        "note: released engine command dispatch-check answered only 10/20",
      ),
      true,
      degradedBoard.stderr,
    );

    // Check with valid minimal assets -> exit 0, advisory on stderr
    writeFileSync(assetsPath, "version: 1\n");
    const degradedCheck = runCheck(["--assets", assetsPath], { cwd: dir, env });
    assert.equal(degradedCheck.status, "handled");
    assert.equal(degradedCheck.exitCode, 0);
    assert.equal(
      degradedCheck.stderr.includes(
        "note: released engine command dispatch-check answered only 10/20",
      ),
      true,
      degradedCheck.stderr,
    );
  });
});

await test("shadow-counts.ts --released prints breakdown and exits non-zero when a trigger holds", async () => {
  await withTempDir((dir) => {
    const state = join(dir, "state");
    const today = new Date().toISOString().slice(0, 10);
    const nowIso = new Date().toISOString();

    // Healthy -> exit 0
    writeCalls(
      state,
      today,
      Array.from({ length: 20 }, () => nativeRow("check", nowIso)),
    );
    const ok = spawnSync(process.execPath, [shadowCounts, "--released"], {
      env: { ...process.env, HOME: dir, XDG_STATE_HOME: state },
      encoding: "utf8",
    });
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(ok.stdout.includes("check"), true, ok.stdout);
    assert.equal(ok.stdout.includes("native=20/20"), true, ok.stdout);
    assert.equal(ok.stdout.includes("other=0/20"), true, ok.stdout);

    // Degraded + other_blind -> exit 1 with action line
    writeCalls(state, today, [
      ...Array.from({ length: 10 }, () => nativeRow("dispatch-check", nowIso)),
      ...Array.from({ length: 10 }, () => deferRow("dispatch-check", "other", nowIso)),
    ]);
    const bad = spawnSync(process.execPath, [shadowCounts, "--released"], {
      env: { ...process.env, HOME: dir, XDG_STATE_HOME: state },
      encoding: "utf8",
    });
    assert.equal(bad.status, 1, bad.stdout + bad.stderr);
    assert.equal(bad.stdout.includes("dispatch-check"), true, bad.stdout);
    assert.equal(bad.stdout.includes("native=10/20"), true, bad.stdout);
    assert.equal(bad.stdout.includes("other=10/20"), true, bad.stdout);
    assert.equal((bad.stdout + bad.stderr).includes("action: run "), true, bad.stdout + bad.stderr);
  });
});
