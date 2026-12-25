// #617 P4b: silent defer before any write, lockfile, or output for `--adjudicate`, `--merge-from`,
// and dirty first-round manifest through `runReviewRound` and `recordReview`.
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import {
  deferUnsupportedRound,
  ledgerEntries,
  nodeTailHooks,
  recordReview,
  reviewWriter,
  runReviewRound,
} from "./entry.ts";
import type { RecordPorts, ReviewOptions, Row } from "./entry.ts";
import { scratch } from "./inputs-harness.process.test.ts";
import { Defer } from "./report-text.ts";
import { roundPorts, temp } from "./round-harness.process.test.ts";
import type { State } from "./round-harness.process.test.ts";
import { A, B, recorder } from "./turn-harness.process.test.ts";

const OPTIONS: ReviewOptions & Row = {
  max_rounds: 3,
  stop_on_regression: true,
  after_cap_blocking: ["security"],
  after_cap_nonblocking: ["follow-up", "accepted-risk"],
  block_followups_before_cap: false,
  round_counting: "patch",
};

void test("adjudicate, merge-from, and dirty first-round manifest defer silently before any write or output", () => {
  scratch("ao-p4b-defer-", (top) => {
    const ledger = join(top, "ledger.jsonl");
    writeFileSync(ledger, "");
    const before = readFileSync(ledger, "utf8");

    for (const args of [
      { adjudicate: true, ref: "PR-12", run_id: "r1" },
      { merge_from: A, ref: "PR-12", run_id: "r1" },
    ]) {
      const snapshot = JSON.stringify(args);
      assert.throws(() => deferUnsupportedRound(args), Defer);
      assert.equal(JSON.stringify(args), snapshot);
    }

    const tail = nodeTailHooks({ adjudicate: false, validateEvidence: () => undefined });
    assert.throws(() => tail.manifest({ dirty: true, result: "clean" }), Defer);
    assert.throws(
      () =>
        nodeTailHooks({ adjudicate: true, validateEvidence: () => undefined }).adjudications(
          {},
          {} as never,
          {} as never,
        ),
      Defer,
    );

    const out: string[] = [];
    const calls: unknown[][] = [];
    const dirtyArgs: Row = {
      ref: "PR-12",
      run_id: "r1",
      result: "clean",
      base: A,
      head: B,
      dirty: true,
      evidence: ["ci"],
      ledger,
    };
    const dirtySnapshot = JSON.stringify(dirtyArgs);
    const state: State = {
      warning: "drift",
      compat: null,
      assets: "",
      assets_error: false,
      target: null,
      repo: "repo",
      checkout_repo: "repo",
      admission: null,
      project_error: null,
      options: { checkout: OPTIONS, target: OPTIONS, none: OPTIONS },
      checkout_ref: "PR-12",
      range: { base: A, head: B, dirty: true, evidence: ["ci"] },
      rc: 0,
      turn: {
        n: 1,
        raise: null,
        message: "",
        mutate: {},
        extra: {},
        ci: [[], [], []],
        snapshot: null,
        total: 0,
        rung: null,
        written: true,
        fix_round: false,
        retries: [],
      },
    };
    const basePorts = roundPorts(dirtyArgs, state, temp, out, calls);
    const write = reviewWriter(
      ledger,
      { map: new Map(), text: "" },
      { env: { AO_HOST_ID: "host-1" }, skillVersion: "1.2.3", durable: false },
    );
    const recPorts: RecordPorts = {
      realpath: (file) => file,
      makedirs: () => undefined,
      refresh: () => undefined,
      checkoutIdentity: () => [],
      refRows: () => [],
      entries: () =>
        ledgerEntries(ledger, { events: ["review-round", "self-review"], strict: true }),
      shadowMatch: (_row, admitted) => admitted,
      turn: recorder({ checkout: null, context: {}, implementers: [], coverage: true }).hooks,
      cap: {
        history: () => ({ rounds: [], decision: {}, final: {} }),
        policy: () => null,
        ordinaryBudget: () => ({ count: 0, remaining: 3, capped: false }),
        replayCycle: () => ({}) as never,
        validateCorrection: () => undefined,
        checkDivergence: () => undefined,
        validateNewRound: () => ({ rounds: [], decision: {}, final: {} }),
      } as never,
      tail,
      redesignRounds: () => [],
      decorate: (row) => row,
      admit: () => undefined,
      write,
    };

    assert.throws(
      () =>
        runReviewRound(dirtyArgs, {
          ...basePorts,
          record: (input) => (deferUnsupportedRound(dirtyArgs), recordReview(input, recPorts)),
        }),
      Defer,
    );
    assert.deepEqual(out, []);
    assert.equal(JSON.stringify(dirtyArgs), dirtySnapshot);
    assert.equal(readFileSync(ledger, "utf8"), before);
    assert.equal(existsSync(`${ledger}.write.lock.sqlite`), false);
  });
});
