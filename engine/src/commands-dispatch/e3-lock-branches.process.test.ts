import assert from "node:assert/strict";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { ledgerLines } from "../commands/ledger/reader.ts";
import { ledgerCacheDir } from "../host/ledger-cache.ts";
import { cleanRef } from "../projection/clean-ref.ts";
import { loadDispatchLedger } from "./dispatch-ledger.ts";
import { runDispatchCheck } from "./entry.ts";
import {
  assets,
  flags,
  identity,
  lines,
  NOW,
  receipt,
  ref,
  round,
  rounds,
  sandbox,
  type Case,
  type Checkout,
  type Fields,
} from "./verdict-harness.process.test.ts";

const handedOff = { _AO_HANDED_OFF: "1" };
const imp = (over: Fields = {}): Fields => receipt({ role: "implementer", ...over });

function setupFinalRepo(repo: Checkout): { base: string; head: string } {
  repo.commit("note.txt", "x");
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  repo.git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  const base = repo.git("rev-parse", "HEAD");
  repo.commit("note.txt", "y");
  return { base, head: repo.git("rev-parse", "HEAD") };
}

await test("E3 red 6: pos parity with archives containing usage/gate/quota-sample/blank lines plus live rows", () => {
  const dir = realpathSync(mkdtempSync("/tmp/dispatch-e3-pos-"));
  try {
    const ledger = join(dir, "ledger.jsonl");
    const a1 = `${ledger}.archive-0000000000000001`;
    const a2 = `${ledger}.archive-0000000000000002`;
    // Archive 1: 6 physical lines, only 2 kept (pos 2 and pos 5)
    writeFileSync(
      a1,
      [
        JSON.stringify({ event: "usage", tokens: 1 }),
        "",
        JSON.stringify(receipt({ run_id: "sel-a1" })),
        JSON.stringify({ event: "gate", result: "pass" }),
        "   ",
        JSON.stringify(round({ run_id: "r-a1" })),
        "",
      ].join("\n"),
    );
    // Archive 2: 4 physical lines, only 1 kept (pos 6+2 = 8)
    writeFileSync(
      a2,
      [
        JSON.stringify({ event: "quota-sample", pct: 10 }),
        "",
        JSON.stringify(round({ run_id: "r-a2" })),
        JSON.stringify({ event: "usage", tokens: 2 }),
        "",
      ].join("\n"),
    );
    // Live ledger: 4 physical lines starting at pos = 10 (NOT 0, NOT entries.length=3!)
    writeFileSync(
      ledger,
      [
        JSON.stringify({ event: "usage", tokens: 3 }),
        "",
        JSON.stringify(round({ run_id: "r-live-1" })),
        JSON.stringify({ event: "dispatch-check", repo: "r", ref: "#12", run_id: "dc-live-2" }),
        "",
      ].join("\n"),
    );
    const oldTime = new Date(Date.now() - 10_000);
    utimesSync(a1, oldTime, oldTime);
    utimesSync(a2, oldTime, oldTime);

    const view = loadDispatchLedger(ledger, { HOME: dir });
    const dropped = new Set(["usage", "gate", "quota-sample"]);
    const expectedPos: [number, string][] = [];
    let totalLines = 0;
    for (const line of ledgerLines(ledger, {})) {
      totalLines++;
      if (line.text.trim() === "") continue;
      const parsed = JSON.parse(line.text) as { event?: string; run_id?: string };
      if (!dropped.has(parsed.event ?? "")) expectedPos.push([line.pos, parsed.run_id ?? ""]);
    }
    const actualPos = view.entries.map((e) => [
      e.pos,
      typeof e.row.run_id === "string" ? e.row.run_id : "",
    ]);
    assert.equal(view.lineCount, totalLines);
    assert.equal(view.lineCount, 14);
    assert.deepEqual(actualPos, expectedPos);
    assert.deepEqual(actualPos, [
      [2, "sel-a1"],
      [5, "r-a1"],
      [8, "r-a2"],
      [12, "r-live-1"],
      [13, "dc-live-2"],
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await test("E3 red 7: no full ledger read while reviews.lock.sqlite is held across all 5 branches", () => {
  const branches: { name: string; spec: Case; final?: boolean }[] = [
    {
      name: "implementer, unbound",
      spec: { name: "imp-unbound", ledger: lines(imp()), env: handedOff },
    },
    {
      name: "implementer, bound",
      spec: { name: "imp-bound", ledger: lines(imp()), before: flags(), env: handedOff },
    },
    {
      name: "reviewer, bound",
      spec: { name: "rev-bound", ledger: lines(receipt()), before: flags(), env: handedOff },
    },
    {
      name: "reviewer, first bind",
      spec: { name: "rev-first", ledger: lines(receipt()), env: handedOff },
    },
    {
      name: "reviewer, final review",
      final: true,
      spec: { name: "rev-final", ledger: "", env: handedOff },
    },
  ];
  for (const branch of branches) {
    const base = realpathSync(mkdtempSync("/tmp/dispatch-e3-b5-"));
    try {
      mkdirSync(join(base, "a"));
      mkdirSync(join(base, "b"));
      let range = { base: "", head: "" };
      const spec: Case =
        branch.final === true
          ? {
              ...branch.spec,
              prepare: (repo) => {
                range = setupFinalRepo(repo);
              },
            }
          : branch.spec;
      const engine = sandbox(spec, join(base, "a"));
      const oracle = sandbox(spec, join(base, "b"));
      let args = flags();
      if (branch.final === true) {
        const capRow = {
          event: "review-cap",
          repo: "r",
          ref: cleanRef(ref),
          decision: "final-review",
          ts: "2026-03-02T10:00:00+00:00",
          base: range.base,
          head: range.head,
          cycle: "c".repeat(32),
          ref_identity: identity,
          host_id: "h",
          skill_version: "1.0.0",
          idempotency_key: "1".repeat(32),
        };
        const content = lines(
          receipt({ ...range, review_families: ["claude"] }),
          ...rounds(3),
          capRow,
        );
        writeFileSync(join(engine.home, "ledger.jsonl"), content);
        writeFileSync(join(oracle.home, "ledger.jsonl"), content);
        args = [...flags({ "--base": range.base, "--head": range.head }), "--final-review"];
      } else if (spec.before !== undefined) {
        engine.python(spec.before);
        oracle.python(spec.before);
      }
      let readsOutside = 0;
      let readsInside = 0;
      let reloads = 0;
      const actual = runDispatchCheck(
        args,
        {
          cwd: engine.cwd,
          assetsPath: engine.env.AGENT_ORCHESTRATION_ASSETS,
          repoRoot: engine.work,
          env: engine.env,
        },
        {
          onLedgerRead: (insideLock) => {
            if (insideLock) readsInside++;
            else readsOutside++;
          },
          onReload: () => {
            reloads++;
          },
        },
      );
      assert.equal(actual.status, "handled", `${branch.name}: ${JSON.stringify(actual)}`);
      assert.equal(readsOutside, 1, `${branch.name}: expected 1 preload read outside lock`);
      assert.equal(readsInside, 0, `${branch.name}: must do 0 ledger reads inside lock`);
      assert.equal(reloads, 0, `${branch.name}: expected 0 reloads`);
      const expected = oracle.python(args);
      assert.equal(actual.exitCode, expected.status, branch.name);
      assert.equal(actual.stdout, expected.stdout, branch.name);
      assert.equal(actual.stderr, expected.stderr, branch.name);
      assert.deepEqual(engine.state(), oracle.state(), branch.name);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  }
});

await test("E3 red 8: review.repo_transfers set defers before reading the ledger", () => {
  const base = realpathSync(mkdtempSync("/tmp/dispatch-e3-transfers-"));
  try {
    const side = sandbox(
      {
        name: "repo transfers",
        ledger: lines(receipt()),
        files: {
          "assets.yaml": assets.replace(
            "never",
            "never\n  review:\n    repo_transfers:\n      github.com/o/old: github.com/o/r",
          ),
        },
        env: handedOff,
      },
      base,
    );
    const before = side.state();
    let reads = 0;
    const actual = runDispatchCheck(
      flags(),
      {
        cwd: side.cwd,
        assetsPath: side.env.AGENT_ORCHESTRATION_ASSETS,
        repoRoot: side.work,
        env: side.env,
      },
      {
        onLedgerRead: () => {
          reads++;
        },
      },
    );
    assert.equal(actual.status, "defer", JSON.stringify(actual));
    assert.equal(reads, 0, "review.repo_transfers must defer before reading the ledger");
    assert.deepEqual(side.state(), before, "defer must write nothing");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

await test("E3: 3 optimistic retries fall back to 1 serialized pass under lock and succeed", () => {
  const base = realpathSync(mkdtempSync("/tmp/dispatch-e3-serial-"));
  try {
    mkdirSync(join(base, "a"));
    mkdirSync(join(base, "b"));
    const spec: Case = {
      name: "3 retries + 1 serialized",
      ledger: lines(receipt()),
      env: handedOff,
    };
    const engine = sandbox(spec, join(base, "a"));
    const oracle = sandbox(spec, join(base, "b"));
    const extra = [0, 1, 2].map((i) =>
      lines({
        event: "dispatch-check",
        ts: NOW,
        repo: "r",
        ref: `feat-other-${i}`,
        run_id: `dc-other-${i}`,
      }),
    );
    for (const line of extra) appendFileSync(join(oracle.home, "ledger.jsonl"), line);
    const reloadEvents: [number, boolean][] = [];
    const args = flags();
    const actual = runDispatchCheck(
      args,
      {
        cwd: engine.cwd,
        assetsPath: engine.env.AGENT_ORCHESTRATION_ASSETS,
        repoRoot: engine.work,
        env: engine.env,
      },
      {
        beforeLock: (attempt) => {
          const chunk = extra[attempt];
          if (chunk !== undefined) appendFileSync(join(engine.home, "ledger.jsonl"), chunk);
        },
        onReload: (attempt, serialized) => {
          reloadEvents.push([attempt, serialized]);
        },
      },
    );
    assert.equal(actual.status, "handled", JSON.stringify(actual));
    assert.deepEqual(reloadEvents, [
      [1, false],
      [2, false],
      [3, true],
    ]);
    const expected = oracle.python(args);
    assert.equal(actual.exitCode, expected.status);
    assert.equal(actual.stdout, expected.stdout);
    assert.deepEqual(engine.state(), oracle.state());
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

await test("E3: governance archive cache is not written on defer or inside lock, and warms on handled verdict", () => {
  const base = realpathSync(mkdtempSync("/tmp/dispatch-e3-cache-"));
  try {
    const cacheRoot = join(base, "xdg-cache");
    const envWithCache = { ...handedOff, XDG_CACHE_HOME: cacheRoot };
    const side = sandbox(
      {
        name: "cache test",
        ledger: lines(receipt(), receipt({ run_id: "sel-2" })),
        env: envWithCache,
      },
      base,
    );
    const ledger = join(side.home, "ledger.jsonl");
    const arch = `${ledger}.archive-0000000000000001`;
    writeFileSync(
      arch,
      lines(
        { event: "usage", ts: NOW, tokens: 10 },
        { event: "review-round", ts: NOW, repo: "other", ref: "#99", run_id: "r-other" },
      ),
    );
    const oldTime = new Date(Date.now() - 15_000);
    utimesSync(arch, oldTime, oldTime);
    const withSettledNow = <T>(run: () => T): T => {
      const realNow = Date.now;
      Date.now = () => realNow() + 10_000;
      try {
        return run();
      } finally {
        Date.now = realNow;
      }
    };
    const deferred = withSettledNow(() =>
      runDispatchCheck(flags({ "--effort": "low" }), {
        cwd: side.cwd,
        assetsPath: side.env.AGENT_ORCHESTRATION_ASSETS,
        repoRoot: side.work,
        env: side.env,
      }),
    );
    assert.equal(deferred.status, "defer");
    assert.equal(existsSync(cacheRoot), false, "defer must not create cache files or directories");

    let cacheExistedBeforeLock = false;
    const first = withSettledNow(() =>
      runDispatchCheck(
        flags({ "--selection": "sel-1", "--worker-run": "run-1" }),
        {
          cwd: side.cwd,
          assetsPath: side.env.AGENT_ORCHESTRATION_ASSETS,
          repoRoot: side.work,
          env: side.env,
        },
        {
          beforeLock: () => {
            cacheExistedBeforeLock = existsSync(cacheRoot);
          },
        },
      ),
    );
    assert.equal(first.status, "handled", JSON.stringify(first));
    assert.equal(cacheExistedBeforeLock, false, "cache must not be written before lock");
    const cacheDir = ledgerCacheDir(side.env);
    assert.ok(cacheDir !== undefined);
    const cachedFiles = readdirSync(cacheDir).filter((n) => n.endsWith(".json"));
    assert.equal(cachedFiles.length, 1, "settled archive should be cached after handled verdict");

    const second = withSettledNow(() =>
      runDispatchCheck(flags({ "--selection": "sel-2", "--worker-run": "run-2" }), {
        cwd: side.cwd,
        assetsPath: side.env.AGENT_ORCHESTRATION_ASSETS,
        repoRoot: side.work,
        env: side.env,
      }),
    );
    assert.equal(second.status, "handled", JSON.stringify(second));
    assert.equal(second.exitCode, 0);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
