import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

import { CAP, more } from "../../supervision/text.ts";
import { runBoardCommand } from "./board.ts";
import {
  BOARD_NUDGE_ERROR,
  BOARD_NUDGE_NOTE,
  NUDGE_STATE,
  boardNudges,
  buildBoardNudgeClaimRows,
  formatNudgeLines,
  nudgeCandidates,
  nudgeDay,
  nudgeDecisionPart,
  readBoardNudgeState,
  type NudgeClaimRow,
  type NudgeCommandContext,
  type NudgePlan,
} from "./nudge.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../../..");
const SCRIPTS = join(REPO_ROOT, "skills/agent-orchestration/scripts");

function withTmp(run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "ao-nudge-"));
  try {
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function pyEval(code: string, payload: unknown): unknown {
  const res = spawnSync("python3", ["-c", code], {
    input: JSON.stringify(payload),
    env: { ...process.env, PYTHONPATH: SCRIPTS, PYTHONDONTWRITEBYTECODE: "1" },
    encoding: "utf8",
    timeout: 10_000,
  });
  assert.equal(res.status, 0, `python3 failed: ${res.stderr}`);
  return JSON.parse(res.stdout);
}

void test("nudgeDay converts UTC and offset timestamps and defers non-UTC zones", () => {
  assert.equal(nudgeDay("2026-12-28T23:30:00Z"), "2026-12-28");
  assert.equal(nudgeDay("2026-12-28T23:30:00-05:00"), "2026-12-29");
  assert.equal(nudgeDay("2026-12-28T01:00:00+02:00"), "2026-12-27");
  assert.throws(() => nudgeDay("2026-12-28T12:00:00Z", "America/New_York"), {
    message: "board.nudge_timezone needs Python",
  });
  assert.throws(() => nudgeDay("2026-12-28T12:00:00"), {
    message: "nudge timestamp needs Python",
  });
});

void test("nudgeCandidates skips healthy/unowned plans and matches Python parity", () => {
  withTmp((dir) => {
    const pdir = join(dir, "plans");
    const alphaPath = join(pdir, "alpha.md");
    const syncPath = join(pdir, "sync.md");
    const assets = join(dir, "assets.yaml");
    const defaultAssets = join(dir, "default-assets.yaml");
    writeFileSync(assets, "preferences: {}\n");
    writeFileSync(defaultAssets, "preferences: {}\n");
    const fs = spawnSync("mkdir", ["-p", pdir]);
    assert.equal(fs.status, 0);
    writeFileSync(alphaPath, "# alpha\n");
    writeFileSync(syncPath, "# sync\n");

    const ctx: NudgeCommandContext = {
      cwd: dir,
      pdir,
      assetsPath: assets,
      defaultAssetsPath: defaultAssets,
    };
    const plans: NudgePlan[] = [
      { name: "alpha", stale: true, lagCount: 0, owningThread: "thread-alpha" },
      { name: "sync", stale: false, lagCount: 2, owningThread: "thread-sync" },
      { name: "healthy", stale: false, lagCount: 0, owningThread: "thread-ok" },
      { name: "unowned", stale: true, lagCount: 1, owningThread: null },
    ];
    const day = nudgeDay("2026-12-28T12:00:00Z");
    const ts = nudgeCandidates(plans, day, ctx);
    assert.equal(ts.length, 2);

    const py = pyEval(
      `
import json, os, sys
from types import SimpleNamespace
import orch_core as core, orch_board as board
data = json.loads(sys.stdin.read())
os.chdir(data["cwd"])
a = SimpleNamespace(assets=data["assets"], repo=None, plans_dir=None, current_harness=None)
plans = {
    p["name"]: {"stale": p["stale"], "lag_count": p["lagCount"], "owning_thread": p["owningThread"]}
    for p in data["plans"]
}
got = board._nudge_candidates(core, a, data["pdir"], plans, data["day"])
print(json.dumps(got))
`,
      { cwd: dir, pdir, assets, plans, day },
    ) as Record<string, { key: string; thread: string; action: string }>;

    assert.deepEqual(
      ts.map((c) => ({ name: c.name, key: c.key, thread: c.thread, action: c.action })),
      Object.entries(py).map(([name, entry]) => ({
        name,
        key: entry.key,
        thread: entry.thread,
        action: entry.action,
      })),
    );
  });
});

void test("readBoardNudgeState handles missing, valid, and malformed state", () => {
  withTmp((dir) => {
    const path = join(dir, NUDGE_STATE);
    const missing = readBoardNudgeState(path);
    assert.deepEqual(missing.state, { days: {} });
    assert.deepEqual({ ...missing.days }, {});

    writeFileSync(
      path,
      JSON.stringify({ days: { alpha: "2026-12-27" }, owner_questions: { t: {} } }),
    );
    const loaded = readBoardNudgeState(path);
    assert.deepEqual({ ...loaded.days }, { alpha: "2026-12-27" });
    assert.deepEqual(loaded.state, { days: { alpha: "2026-12-27" }, owner_questions: { t: {} } });

    writeFileSync(path, "{bad");
    assert.throws(
      () => readBoardNudgeState(path),
      (err: Error) => err.message.includes("invalid JSON"),
    );

    writeFileSync(path, JSON.stringify({ days: { alpha: "not-a-date" } }));
    assert.throws(
      () => readBoardNudgeState(path),
      (err: Error) => err.message.includes("invalid days"),
    );
  });
});

void test("boardNudges read-only filters claimed days, caps output, and warns on malformed state", () => {
  withTmp((dir) => {
    const path = join(dir, NUDGE_STATE);
    const day = "2026-12-28";
    const candidates = [
      { name: "alpha", key: "k1", thread: "t1", reason: "stale" as const, action: "action: a" },
      { name: "beta", key: "k2", thread: "t2", reason: "lag" as const, action: "action: b" },
      { name: "gamma", key: "k3", thread: "t3", reason: "stale" as const, action: "action: c" },
    ];

    // Empty candidates do not touch disk.
    assert.deepEqual(boardNudges([], day, dir, true, undefined), {
      kind: "ok",
      nudges: [],
      extra: 0,
      note: undefined,
    });
    assert.equal(existsSync(path), false);

    writeFileSync(path, JSON.stringify({ days: { alpha: day, beta: "2026-12-27" } }));
    const readRes = boardNudges(candidates, day, dir, false, 1);
    assert.equal(readRes.kind, "ok");
    assert.deepEqual(
      readRes.nudges.map((n) => n.name),
      ["beta"],
    );
    assert.equal(readRes.extra, 1);
    assert.equal(readRes.note, undefined);

    writeFileSync(path, "{not json");
    const warnRes = boardNudges(candidates, day, dir, false, undefined);
    assert.equal(warnRes.kind, "ok");
    assert.equal(warnRes.nudges.length, 3);
    assert.equal(warnRes.note, BOARD_NUDGE_NOTE);
  });
});

void test("boardNudges claim persists atomically, deduplicates same day, and emits parity claim rows", () => {
  withTmp((dir) => {
    const path = join(dir, NUDGE_STATE);
    const day = "2026-12-28";
    const nowIso = "2026-12-28T12:34:56.789Z";
    const candidates = [
      {
        name: "alpha",
        key: "k1",
        thread: "thread-alpha",
        reason: "stale" as const,
        action: "action: a",
      },
      {
        name: "beta",
        key: "k2",
        thread: "thread-beta",
        reason: "lag" as const,
        action: "action: b",
      },
    ];
    writeFileSync(path, JSON.stringify({ days: {}, owner_questions: { "t-1": {} } }));

    const appended: NudgeClaimRow[] = [];
    const first = boardNudges(candidates, day, dir, true, undefined, nowIso, {
      append: (rows) => {
        appended.push(...rows);
        return undefined;
      },
    });
    assert.equal(first.kind, "ok");
    assert.equal(first.nudges.length, 2);
    assert.equal(first.note, undefined);

    const saved = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    assert.deepEqual(saved.days, { alpha: day, beta: day });
    assert.deepEqual(saved.owner_questions, { "t-1": {} });

    // Parity check against Python _quality_claim_rows.
    const pyRows = pyEval(
      `
import json, sys
from datetime import datetime
import orch_core as core, orch_usage_commands as usage
data = json.loads(sys.stdin.read())
now = datetime.fromisoformat(data["now"].replace("Z", "+00:00"))
claims = [(c["name"], c["thread"], {"reason": c["reason"]}) for c in data["candidates"]]
rows = usage._quality_claim_rows(core, data["path"], "board-nudge", claims, now, data["day"])
print(json.dumps(list(rows.values())))
`,
      { path, candidates, now: nowIso, day },
    ) as NudgeClaimRow[];
    assert.deepEqual(appended, pyRows);

    // Second claim same day emits nothing and does not call append.
    const second = boardNudges(candidates, day, dir, true, undefined, nowIso, {
      append: () => {
        throw new Error("should not append when nothing emitted");
      },
    });
    assert.deepEqual(second, { kind: "ok", nudges: [], extra: 0, note: undefined });

    // Quality ledger failure warning propagates as note.
    const nextDay = "2026-12-29";
    const warned = boardNudges(candidates, nextDay, dir, true, 1, nowIso, {
      append: () => "quality claim telemetry could not be written",
    });
    assert.equal(warned.kind, "ok");
    assert.equal(warned.nudges.length, 1);
    assert.equal(warned.extra, 1);
    assert.equal(warned.note, "quality claim telemetry could not be written");

    // Malformed JSON in claim mode returns error action.
    writeFileSync(path, "{broken");
    assert.deepEqual(boardNudges(candidates, nextDay, dir, true, undefined), {
      kind: "error",
      action: BOARD_NUDGE_ERROR,
    });

    // Non-printable thread IDs are skipped in quality rows.
    const skipped = buildBoardNudgeClaimRows(
      path,
      [{ name: "x", key: "k", thread: "bad\nthread", reason: "stale", action: "a" }],
      nowIso,
      day,
      "/tmp/ns",
    );
    assert.deepEqual(skipped, []);
  });
});

void test("nudgeDecisionPart and formatNudgeLines match display contract", () => {
  assert.equal(nudgeDecisionPart(false, false, undefined, "orch.py board --nudge"), undefined);
  assert.equal(
    nudgeDecisionPart(false, true, BOARD_NUDGE_NOTE, "orch.py board --nudge"),
    undefined,
  );
  assert.equal(
    nudgeDecisionPart(false, true, undefined, "orch.py board --nudge"),
    "claim nudges with orch.py board --nudge",
  );
  assert.equal(
    nudgeDecisionPart(true, true, undefined, "orch.py board --nudge"),
    "send the listed daily nudges",
  );

  const many = Array.from({ length: CAP + 2 }, (_, i) => ({
    name: `p${i}`,
    key: `k${i}`,
    thread: `t${i}`,
    reason: "stale" as const,
    action: `action: nudge t${i}`,
  }));
  const compact = formatNudgeLines(many, 3, false);
  assert.equal(compact.length, CAP + 2);
  assert.equal(compact[CAP], more(2));
  assert.equal(compact[CAP + 1], more(3));

  const full = formatNudgeLines(many, 0, true);
  assert.equal(full.length, CAP + 2);
  assert.equal(full[0], "  action: nudge t0");
});

void test("data-loss: read-only plans dir does not append quality ledger rows", () => {
  withTmp((dir) => {
    const pdir = join(dir, "plans");
    assert.equal(spawnSync("mkdir", ["-p", pdir]).status, 0);
    chmodSync(pdir, 0o555);
    const candidates = [
      { name: "alpha", key: "k1", thread: "t1", reason: "stale" as const, action: "action: a" },
    ];
    let appended = false;
    try {
      assert.throws(
        () =>
          boardNudges(candidates, "2026-12-28", pdir, true, undefined, "2026-12-28T12:00:00Z", {
            append: () => {
              appended = true;
              return undefined;
            },
          }),
        { message: "owner lock or write failed before replace" },
      );
      assert.equal(appended, false);
      assert.equal(existsSync(join(pdir, NUDGE_STATE)), false);
    } finally {
      chmodSync(pdir, 0o755);
    }
  });
});

void test("__proto__ plan key is stored safely and not re-claimed", () => {
  withTmp((dir) => {
    const path = join(dir, NUDGE_STATE);
    const day = "2026-12-28";
    const candidates = [
      { name: "__proto__", key: "k1", thread: "t1", reason: "stale" as const, action: "action: a" },
    ];
    const first = boardNudges(candidates, day, dir, true, undefined);
    assert.equal(first.kind, "ok");
    assert.equal(first.nudges.length, 1);
    const raw = readFileSync(path, "utf8");
    assert.equal(raw.includes('"__proto__": "2026-12-28"'), true);

    const second = boardNudges(candidates, day, dir, true, undefined);
    assert.deepEqual(second, { kind: "ok", nudges: [], extra: 0, note: undefined });
  });
});

void test("sync action path collision matches Python parity", () => {
  withTmp((dir) => {
    const pdir = join(dir, "plans");
    const assets = join(dir, "assets.yaml");
    const defaultAssets = join(dir, "default-assets.yaml");
    assert.equal(spawnSync("mkdir", ["-p", pdir]).status, 0);
    writeFileSync(assets, "preferences: {}\n");
    writeFileSync(defaultAssets, "preferences: {}\n");
    writeFileSync(join(pdir, "alpha.md"), "# alpha\n");
    // Collision file in cwd forces `plans/alpha.md` instead of bare `alpha`.
    writeFileSync(join(dir, "alpha"), "collision\n");

    const ctx: NudgeCommandContext = {
      cwd: dir,
      pdir,
      assetsPath: assets,
      defaultAssetsPath: defaultAssets,
    };
    const plans: NudgePlan[] = [{ name: "alpha", stale: false, lagCount: 1, owningThread: "t1" }];
    const day = nudgeDay("2026-12-28T12:00:00Z");
    const ts = nudgeCandidates(plans, day, ctx);
    assert.equal(ts[0]?.action.includes("orch.py item sync plans/alpha.md"), true);

    const py = pyEval(
      `
import json, os, sys
from types import SimpleNamespace
import orch_core as core, orch_board as board
data = json.loads(sys.stdin.read())
os.chdir(data["cwd"])
a = SimpleNamespace(assets=data["assets"], repo=None, plans_dir=None, current_harness=None)
plans = {p["name"]: {"stale": p["stale"], "lag_count": p["lagCount"], "owning_thread": p["owningThread"]} for p in data["plans"]}
print(json.dumps(board._nudge_candidates(core, a, data["pdir"], plans, data["day"])))
`,
      { cwd: dir, pdir, assets, plans, day },
    ) as Record<string, { action: string }>;
    assert.equal(ts[0].action, py.alpha?.action);
  });
});

void test("Unicode telemetry IDs, compact timestamps, and year 0000 match Python", () => {
  withTmp((dir) => {
    const path = join(dir, NUDGE_STATE);
    const day = "2026-12-28";
    const compact = "20261228T120000+0000";
    const candidates = [
      { name: "alpha", key: "k1", thread: "hilo-é", reason: "stale" as const, action: "action: a" },
    ];
    const rows = buildBoardNudgeClaimRows(path, candidates, compact, day, "/tmp/ns");
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.ts, "2026-12-28T12:00:00+00:00");

    const pyRows = pyEval(
      `
import json, sys
from datetime import datetime
import orch_core as core, orch_usage_commands as usage
data = json.loads(sys.stdin.read())
now = datetime.fromisoformat(data["now"])
claims = [(c["name"], c["thread"], {"reason": c["reason"]}) for c in data["candidates"]]
rows = usage._quality_claim_rows(core, data["path"], "board-nudge", claims, now, data["day"])
print(json.dumps(list(rows.values())))
`,
      { path: "/tmp/ns", candidates, now: compact, day },
    ) as NudgeClaimRow[];
    assert.deepEqual(rows, pyRows);

    assert.throws(() => nudgeDay("0000-01-01T00:00:00Z"), {
      message: "nudge timestamp needs Python",
    });

    // Year 0000 crossing midnight into 0001-01-01 UTC must still be rejected, matching Python.
    const midnight = "0000-12-31T23:30:00-01:00";
    assert.throws(() => nudgeDay(midnight), { message: "nudge timestamp needs Python" });
    assert.throws(() => buildBoardNudgeClaimRows(path, candidates, midnight, day, "/tmp/ns"), {
      message: "nudge timestamp needs Python",
    });
    const pyReject = pyEval(
      `
import json, sys
from datetime import datetime
ts = json.loads(sys.stdin.read())["ts"]
try:
    datetime.fromisoformat(ts)
    print(json.dumps({"rejected": False}))
except ValueError:
    print(json.dumps({"rejected": True}))
`,
      { ts: midnight },
    ) as { rejected: boolean };
    assert.equal(pyReject.rejected, true);
  });
});

void test("quality append runs only after casCommit succeeds and serialization defers before append", () => {
  withTmp((dir) => {
    const path = join(dir, NUDGE_STATE);
    const day = "2026-12-28";
    const nowIso = "2026-12-28T12:00:00Z";
    const candidates = [
      { name: "alpha", key: "k1", thread: "t1", reason: "stale" as const, action: "action: a" },
      { name: "beta", key: "k2", thread: "t2", reason: "stale" as const, action: "action: b" },
      { name: "gamma", key: "k3", thread: "t3", reason: "stale" as const, action: "action: c" },
    ];
    writeFileSync(path, JSON.stringify({ days: {} }) + "\n");

    const seenClaims: string[] = [];
    let calls = 0;
    const claimed = boardNudges(candidates, day, dir, true, 2, nowIso, {
      append: (rows) => {
        calls++;
        // State file is already persisted on disk before append is invoked.
        const saved = JSON.parse(readFileSync(path, "utf8")) as { days: Record<string, string> };
        assert.deepEqual(saved.days, { alpha: day, beta: day });
        for (const row of rows) seenClaims.push(row.claim);
        return undefined;
      },
    });
    assert.equal(claimed.kind, "ok");
    assert.deepEqual(
      claimed.nudges.map((n) => n.name),
      ["alpha", "beta"],
    );
    assert.equal(calls, 1);
    assert.equal(seenClaims.length, 2);
    assert.equal(new Set(seenClaims).size, 2);

    // Plan named "123" defers during pyJson serialization BEFORE append is called.
    let appendCalled = false;
    assert.throws(
      () =>
        boardNudges(
          [
            {
              name: "123",
              key: "k123",
              thread: "t1",
              reason: "stale" as const,
              action: "action: n",
            },
          ],
          day,
          dir,
          true,
          undefined,
          nowIso,
          {
            append: () => {
              appendCalled = true;
              return undefined;
            },
          },
        ),
      { message: "integer-like key order needs Python" },
    );
    assert.equal(appendCalled, false);
  });
});

void test("board --nudge end-to-end matches Python parity on claim, rerun, and corrupt state", () => {
  const mtime = new Date("2026-03-01T00:00:00Z");
  const now = "2026-04-01T00:00:00+00:00";
  const planText = [
    "# Plan",
    "",
    "## Current state (rewrite in place)",
    "",
    "Owner thread: owner-1",
    "",
    "| ID | Item | State | PR / issue | Needs owner | After | Updated |",
    "|---|---|---|---|---|---|---|",
    "| n1 | Item n1 | running |  | no | | |",
    "",
  ].join("\n");

  const makeBox = (base: string, corruptState?: string) => {
    const home = join(base, "home");
    const work = join(base, "work");
    const pdir = join(home, "plans");
    const assetsPath = join(home, "assets.yaml");
    mkdirSync(pdir, { recursive: true });
    mkdirSync(work, { recursive: true });
    writeFileSync(assetsPath, "providers: []\n");
    const planPath = join(pdir, "n.md");
    writeFileSync(planPath, planText);
    utimesSync(planPath, mtime, mtime);
    if (corruptState !== undefined) writeFileSync(join(pdir, NUDGE_STATE), corruptState);
    const bin = join(base, "bin");
    mkdirSync(bin, { recursive: true });
    const gh = join(bin, "gh");
    writeFileSync(gh, "#!/bin/sh\nexit 1\n");
    chmodSync(gh, 0o755);
    const env: NodeJS.ProcessEnv = {
      HOME: home,
      XDG_CONFIG_HOME: join(home, ".config"),
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      LANG: "C.UTF-8",
    };
    return { home, work, pdir, assetsPath, env };
  };

  const runPy = (box: ReturnType<typeof makeBox>, args: string[]) => {
    const proc = spawnSync("python3", [join(SCRIPTS, "orch.py"), "board", ...args], {
      cwd: box.work,
      env: { ...box.env, AO_NO_ENGINE: "1" },
      encoding: "utf8",
    });
    assert.equal(proc.error, undefined);
    return { exitCode: proc.status ?? 1, stdout: proc.stdout, stderr: proc.stderr };
  };

  withTmp((root) => {
    const tsBox = makeBox(join(root, "ts"));
    const pyBox = makeBox(join(root, "py"));
    const tsArgs = ["--plans-dir", tsBox.pdir, "--nudge", "--now", now];
    const pyArgs = ["--plans-dir", pyBox.pdir, "--nudge", "--now", now];

    // 1. Initial claim writes .board-nudges.json and matches Python stdout/stderr/exitCode.
    const ts1 = runBoardCommand(tsArgs, {
      home: tsBox.home,
      cwd: tsBox.work,
      assetsPath: tsBox.assetsPath,
      env: tsBox.env,
    });
    const py1 = runPy(pyBox, pyArgs);
    assert.equal(ts1.kind, "handled");
    assert.equal(ts1.exitCode, py1.exitCode);
    assert.equal(ts1.stderr, py1.stderr);
    assert.equal(
      ts1.stdout.replaceAll(tsBox.pdir, "<PDIR>"),
      py1.stdout.replaceAll(pyBox.pdir, "<PDIR>"),
    );
    assert.equal(
      readFileSync(join(tsBox.pdir, NUDGE_STATE), "utf8"),
      readFileSync(join(pyBox.pdir, NUDGE_STATE), "utf8"),
    );

    // 2. Same-day rerun deduplicates identically.
    const ts2 = runBoardCommand(tsArgs, {
      home: tsBox.home,
      cwd: tsBox.work,
      assetsPath: tsBox.assetsPath,
      env: tsBox.env,
    });
    const py2 = runPy(pyBox, pyArgs);
    assert.equal(ts2.kind, "handled");
    assert.equal(ts2.exitCode, py2.exitCode);
    assert.equal(ts2.stderr, py2.stderr);
    assert.equal(
      ts2.stdout.replaceAll(tsBox.pdir, "<PDIR>"),
      py2.stdout.replaceAll(pyBox.pdir, "<PDIR>"),
    );

    // 3. Corrupt state exits 1 with exact Python error line.
    const tsBad = makeBox(join(root, "ts-bad"), "{bad json");
    const pyBad = makeBox(join(root, "py-bad"), "{bad json");
    const ts3 = runBoardCommand(["--plans-dir", tsBad.pdir, "--nudge", "--now", now], {
      home: tsBad.home,
      cwd: tsBad.work,
      assetsPath: tsBad.assetsPath,
      env: tsBad.env,
    });
    const py3 = runPy(pyBad, ["--plans-dir", pyBad.pdir, "--nudge", "--now", now]);
    assert.equal(ts3.kind, "handled");
    assert.equal(ts3.exitCode, 1);
    assert.equal(ts3.exitCode, py3.exitCode);
    assert.equal(ts3.stdout, py3.stdout);
    assert.equal(ts3.stderr, py3.stderr);
  });
});

void test("board --nudge defers before writing state or lock on report() defers (G1)", () => {
  const now = "2026-04-01T00:00:00+00:00";
  const stale = new Date("2026-03-01T00:00:00Z");
  const ancient = new Date("2024-01-01T00:00:00Z");
  const planWith = (rows: string, extra = "") =>
    [
      "# Plan",
      "",
      "## Current state (rewrite in place)",
      "",
      "Owner thread: owner-1",
      "",
      "| ID | Item | State | PR / issue | Needs owner | After | Updated |",
      "|---|---|---|---|---|---|---|",
      rows,
      extra,
      "",
    ].join("\n");

  const assertDefersClean = (
    root: string,
    name: string,
    expected: string,
    setup: (pdir: string) => void,
  ) => {
    const base = join(root, name);
    const home = join(base, "home");
    const work = join(base, "work");
    const pdir = join(home, "plans");
    const assetsPath = join(home, "assets.yaml");
    mkdirSync(pdir, { recursive: true });
    mkdirSync(work, { recursive: true });
    writeFileSync(assetsPath, "providers: []\n");
    setup(pdir);
    assert.throws(
      () =>
        runBoardCommand(["--plans-dir", pdir, "--nudge", "--now", now], {
          home,
          cwd: work,
          assetsPath,
          env: {
            HOME: home,
            XDG_CONFIG_HOME: join(home, ".config"),
            PATH: process.env.PATH ?? "",
            LANG: "C.UTF-8",
          },
        }),
      { message: expected },
    );
    assert.equal(existsSync(join(pdir, NUDGE_STATE)), false);
    assert.equal(existsSync(join(pdir, NUDGE_STATE + ".lock.sqlite")), false);
    assert.equal(existsSync(join(pdir, NUDGE_STATE + ".lock")), false);
  };

  withTmp((root) => {
    // 1. Stale owned plan untouched >= 10,000 h.
    assertDefersClean(root, "ancient", "age form needs Python", (pdir) => {
      const p = join(pdir, "n.md");
      writeFileSync(p, planWith("| n1 | Item n1 | running |  | no | | |"));
      utimesSync(p, ancient, ancient);
    });

    // 2. Linked plan (m.md -> n.md) with pending owner decision.
    assertDefersClean(root, "linked", "linked plans need Python", (pdir) => {
      const p = join(pdir, "n.md");
      writeFileSync(p, planWith("| n1 | Item n1 | pending |  | yes: pick one | | |"));
      utimesSync(p, stale, stale);
      symlinkSync(p, join(pdir, "m.md"));
    });

    // 3. needs-owner row with nested value in Decisions.
    assertDefersClean(root, "nested-decision", "decision entry needs Python", (pdir) => {
      const p = join(pdir, "n.md");
      const entry = JSON.stringify([
        {
          at: "2026-03-01T10:00:00+00:00",
          text: "x",
          question: "pick one",
          source: "owner-1",
          n: 1.5,
        },
      ]);
      const rows = [
        "| ID | Item | State | PR / issue | Needs owner | Updated | Decisions | Asked at | Rejected decisions |",
        "|---|---|---|---|---|---|---|---|---|",
        `| n1 | Item n1 | pending |  | yes: pick one | | ${entry} | | |`,
      ].join("\n");
      writeFileSync(
        p,
        [
          "# Plan",
          "",
          "## Current state (rewrite in place)",
          "",
          "Owner thread: owner-1",
          "",
          rows,
          "",
        ].join("\n"),
      );
      utimesSync(p, stale, stale);
    });
  });
});
