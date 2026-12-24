// A handler that throws must read `handler failed:` with the colon: the shadow record buckets on it,
// and without it a broken engine is filed as `other`.
import assert from "node:assert/strict";
import { test } from "node:test";

import { runLogMutation } from "../ledger/log.ts";
import { runPlansClose } from "../plans/close.ts";
import { runPlansDecide } from "../plans/decide.ts";
import { runPlansHold } from "../plans/hold.ts";
import { runPlansItem } from "../plans/item.ts";
import { runPlansReopen } from "../plans/reopen.ts";
import { logRetroStart } from "../retro/start.ts";

/** A host context whose every read throws, as a broken handler would. */
function broken<T>(): T {
  return new Proxy(
    {},
    {
      get() {
        throw new Error("boom");
      },
    },
  ) as T;
}

const commands: [string, () => { status: string; reason?: string }][] = [
  ["item", () => runPlansItem(["p", "i-1", "--state", "done"], broken())],
  [
    "log",
    () =>
      runLogMutation(
        ["--event", "complete", "--ref", "a", "--outcome", "ok", "--repo", "r"],
        broken(),
      ),
  ],
  ["pause", () => runPlansHold("pause", ["--plan", "p", "--reason", "x"], broken())],
  ["resume", () => runPlansHold("resume", ["--plan", "p"], broken())],
  ["decide", () => runPlansDecide(["p", "i-1", "yes"], broken())],
  ["reopen", () => runPlansReopen(["reopen", "p"], broken())],
  ["close", () => runPlansClose(["close", "p", "--note", "x"], broken())],
  ["retro", () => logRetroStart(["--event", "retro", "--phase", "start", "--repo", "r"], broken())],
];

for (const [name, run] of commands)
  void test(`a broken ${name} handler is named as failed`, () => {
    const result = run();
    assert.equal(result.status, "defer");
    assert.equal(result.reason, "handler failed: boom");
  });
