import assert from "node:assert/strict";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { cleanRef } from "../projection/clean-ref.ts";
import { runDispatchCheck } from "./entry.ts";
import {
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
  type Fields,
} from "./verdict-harness.process.test.ts";

const handedOff = { _AO_HANDED_OFF: "1" };
const imp = (over: Fields = {}): Fields => receipt({ role: "implementer", ...over });
const retroRow = (event: string, over: Fields = {}): Fields => ({
  event,
  ts: "2026-03-02T10:30:00+00:00",
  repo: "r",
  ref: cleanRef(ref),
  ref_identity: identity,
  ...over,
});

function makePair(spec: Case) {
  const base = realpathSync(mkdtempSync("/tmp/dispatch-e3-red-"));
  mkdirSync(join(base, "a"));
  mkdirSync(join(base, "b"));
  const engine = sandbox(spec, join(base, "a"));
  const oracle = sandbox(spec, join(base, "b"));
  return { base, engine, oracle };
}

await test("E3 red 1: usage/gate/quota-sample appended between preload and lock -> 0 reloads, parity with Python", () => {
  const { base, engine, oracle } = makePair({
    name: "irrelevant tail",
    ledger: lines(receipt()),
    env: handedOff,
  });
  try {
    const noise = lines(
      { event: "usage", ts: NOW, repo: "r", ref: "#12", tokens: 500 },
      { event: "gate", ts: NOW, gate: "land-check", result: "pass" },
      { event: "quota-sample", ts: NOW, provider: "claude", pct: 42 },
    );
    appendFileSync(join(oracle.home, "ledger.jsonl"), noise);
    let reloads = 0;
    let readsInsideLock = 0;
    let injected = false;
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
        beforeLock: () => {
          if (injected) return;
          injected = true;
          appendFileSync(join(engine.home, "ledger.jsonl"), noise);
        },
        onReload: () => {
          reloads++;
        },
        onLedgerRead: (insideLock) => {
          if (insideLock) readsInsideLock++;
        },
      },
    );
    assert.equal(actual.status, "handled", JSON.stringify(actual));
    assert.equal(reloads, 0, "irrelevant tail must not trigger a reload");
    assert.equal(readsInsideLock, 0, "must not scan ledger under reviews.lock.sqlite");
    const expected = oracle.python(args);
    assert.equal(actual.exitCode, expected.status);
    assert.equal(actual.stdout, expected.stdout);
    assert.equal(actual.stderr, expected.stderr);
    assert.deepEqual(engine.state(), oracle.state());
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

await test("E3 red 2: review-round of same PR appended between preload and lock -> rebuilt, hits cap like Python", () => {
  const { base, engine, oracle } = makePair({
    name: "same-pr cap race",
    ledger: lines(receipt(), ...rounds(2)),
    env: handedOff,
  });
  try {
    const thirdRound = lines(
      round({ ref: cleanRef(ref), run_id: "run-20", round: 3, outcome: "findings" }),
    );
    appendFileSync(join(oracle.home, "ledger.jsonl"), thirdRound);
    let reloads = 0;
    let injected = false;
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
        beforeLock: () => {
          if (injected) return;
          injected = true;
          appendFileSync(join(engine.home, "ledger.jsonl"), thirdRound);
        },
        onReload: () => {
          reloads++;
        },
      },
    );
    assert.equal(reloads, 1, "same-PR review-round must trigger rebuild outside lock");
    assert.equal(actual.status, "defer", JSON.stringify(actual));
    const enginePy = engine.python(args);
    const oraclePy = oracle.python(args);
    assert.notEqual(oraclePy.status, 0);
    assert.equal(enginePy.status, oraclePy.status);
    assert.equal(enginePy.stdout, oraclePy.stdout);
    assert.equal(enginePy.stderr, oraclePy.stderr);
    assert.deepEqual(engine.state(), oracle.state());
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

await test("E3 red 3: second select of same selection appended between preload and lock -> rebuilt, refused as bound", () => {
  const { base, engine, oracle } = makePair({
    name: "duplicate select race",
    ledger: lines(receipt()),
    env: handedOff,
  });
  try {
    const competingBind = lines({
      event: "select",
      ts: NOW,
      repo: "r",
      ref: cleanRef(ref),
      run_id: "sel-1",
      worker_run: "run-other",
      exact_run: true,
      role: "reviewer",
      ref_identity: identity,
    });
    appendFileSync(join(oracle.home, "ledger.jsonl"), competingBind);
    let reloads = 0;
    let injected = false;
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
        beforeLock: () => {
          if (injected) return;
          injected = true;
          appendFileSync(join(engine.home, "ledger.jsonl"), competingBind);
        },
        onReload: () => {
          reloads++;
        },
      },
    );
    assert.equal(reloads, 1, "competing select must trigger rebuild outside lock");
    assert.equal(actual.status, "defer", JSON.stringify(actual));
    const enginePy = engine.python(args);
    const oraclePy = oracle.python(args);
    assert.notEqual(oraclePy.status, 0);
    assert.equal(enginePy.status, oraclePy.status);
    assert.equal(enginePy.stdout, oraclePy.stdout);
    assert.equal(enginePy.stderr, oraclePy.stderr);
    assert.deepEqual(engine.state(), oracle.state());
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

await test("E3 red 4: retro dispatch reservation appended between preload and lock (implementer) -> rebuilt, defers", () => {
  const { base, engine, oracle } = makePair({
    name: "implementer retro race",
    ledger: lines(imp()),
    env: handedOff,
  });
  try {
    const reservation = lines(
      retroRow("dispatch", {
        reservation_state: "reserved",
        expires_at: "2026-03-02T14:00:00+00:00",
      }),
    );
    appendFileSync(join(oracle.home, "ledger.jsonl"), reservation);
    let reloads = 0;
    let injected = false;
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
        beforeLock: () => {
          if (injected) return;
          injected = true;
          appendFileSync(join(engine.home, "ledger.jsonl"), reservation);
        },
        onReload: () => {
          reloads++;
        },
      },
    );
    assert.equal(reloads, 1, "late retro reservation must trigger rebuild outside lock");
    assert.equal(actual.status, "defer", JSON.stringify(actual));
    assert.equal(actual.reason, "retro dispatch reservation needs Python");
    const enginePy = engine.python(args);
    const oraclePy = oracle.python(args);
    assert.equal(enginePy.status, oraclePy.status);
    assert.equal(enginePy.stdout, oraclePy.stdout);
    assert.deepEqual(engine.state(), oracle.state());
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

await test("E3 red 5: rotation between preload and lock -> rebuilt, succeeds with Python parity", () => {
  const { base, engine, oracle } = makePair({
    name: "rotation race",
    ledger: lines(receipt()),
    env: handedOff,
  });
  try {
    const rotate = (home: string) => {
      const ledger = join(home, "ledger.jsonl");
      renameSync(ledger, `${ledger}.archive-0000000000000001`);
      writeFileSync(ledger, lines({ event: "usage", ts: NOW, tokens: 7 }));
    };
    rotate(oracle.home);
    let reloads = 0;
    let readsInsideLock = 0;
    let injected = false;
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
        beforeLock: () => {
          if (injected) return;
          injected = true;
          rotate(engine.home);
        },
        onReload: () => {
          reloads++;
        },
        onLedgerRead: (insideLock) => {
          if (insideLock) readsInsideLock++;
        },
      },
    );
    assert.equal(reloads, 1, "rotation must trigger rebuild outside lock");
    assert.equal(readsInsideLock, 0, "rebuild must happen outside lock");
    assert.equal(actual.status, "handled", JSON.stringify(actual));
    const expected = oracle.python(args);
    assert.equal(actual.exitCode, expected.status);
    assert.equal(actual.stdout, expected.stdout);
    assert.equal(actual.stderr, expected.stderr);
    assert.deepEqual(engine.state(), oracle.state());
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
