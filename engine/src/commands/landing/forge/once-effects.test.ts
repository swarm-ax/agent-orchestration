// One-call landing's first effect on fakes (#1737 R2): a sleep, the backoff's or the bounded landing
// lock's, or a fresh retry's marker removal turns a later Defer of the attempt into the
// checks-pending hold until its queue or merge writes the attempt marker, and the next attempt
// starts outside that mutation again. once.test.ts's O25 has the two-way read of the checks.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Defer } from "../../review/report-text.ts";
import type { LandArgs } from "../command.ts";
import type { LandingStop } from "../stop.ts";
import { PendingRequiredChecks } from "./entry.ts";
import { A, dict, execute, GITHUB, H, ISSUES, RANGE } from "./once-fakes.test.ts";
import type { Run } from "./once-fakes.test.ts";

const WAITING: LandArgs = { ...A, wait_checks: true, _wait_checks_deadline: 100 };
const LATER = new Defer("a later read Python decides");
const NOT_ADMITTED = dict({ status: "not admitted" });

/** The checks-pending hold naming `names`. */
function holds(run: Run, names: string): void {
  const stop = run.got as LandingStop;
  assert.equal(stop.recorded, "checks-pending", String(run.got));
  assert.equal(
    stop.action,
    `hold landing; wait for required checks on ${H}, then rerun this command (pending: ${names})`,
  );
}

void test("R2: the attempt after a queue that wrote its marker starts outside the mutation, so its Defer holds", () => {
  let reads = 0;
  const run = execute(
    WAITING,
    { useQueue: true },
    {
      forge: (operation: string) => {
        if (operation === "status") return NOT_ADMITTED;
        if (operation === "queue") throw new PendingRequiredChecks(H, ["ci"]);
        if (++reads === 2) throw LATER;
        return dict(RANGE);
      },
    },
  );
  // The whole sequence, so a missing marker write fails too: the queue writes its marker, holds,
  // removes it, and the backoff sleeps before the next attempt's read.
  assert.deepEqual(
    run.events.map((event) => event[0]),
    "try forge forge recheck effect read write forge unlink sleep try forge".split(" "),
  );
  holds(run, "ci");
});

void test("R2: a wait for the bounded landing lock is an effect, so a Defer after it holds", () => {
  let polls = 0;
  const run = execute(
    WAITING,
    {},
    {
      lock: () => ++polls > 1,
      forge: (operation: string) => {
        if (operation === "read") throw LATER;
        return dict(RANGE);
      },
    },
  );
  assert.equal(run.events.filter((event) => event[0] === "sleep").length, 1);
  holds(run, "required checks");
});

void test("R2: a fresh retry's marker removal is an effect, so GitHub's Defer before its marker holds", () => {
  for (const useQueue of [false, true]) {
    let markers = 0;
    const run = execute(
      { ...GITHUB, retry_removed: "ev-1" },
      { useQueue },
      {
        state: (options: { onRetryRemoved?: (id: string) => void }) => {
          options.onRetryRemoved?.("ev-1");
          return [H, "main", "open", ISSUES];
        },
        marker: () => (++markers === 1 ? dict({ state: "pending", retry_removed: "ev-0" }) : null),
        forge: (operation: string) => {
          if (operation === "queue" || operation === "merge") throw LATER;
          return dict(RANGE);
        },
      },
    );
    // No check is pending yet, so the hold names what Python's timeout would.
    holds(run, "required checks");
    const kinds = run.events.map((event) => event[0]);
    assert.equal(kinds.filter((kind) => kind === "unlink").length, 1);
    assert.ok(!kinds.includes("write") && !kinds.includes("sleep"));
  }
});
