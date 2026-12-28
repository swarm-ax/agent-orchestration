import assert from "node:assert/strict";
import { test } from "node:test";

import { readLowering, STREAM_FLAGS_ACTION } from "./native-build-lowering.ts";

// Records of scriptc 0.5.2, shortened.
const LOAD = 'scriptc timing {"phase":"frontend-load","phase_ms":4378.8}';
const EMIT = 'scriptc lowering {"phase":"reachable-emit","phase_ms":53233.6,"reachable":4690}';
const ABORT = 'scriptc lowering {"phase":"reachable-emit","reachable":0,"aborted":"stream-flags"}';
const RELOWER = 'scriptc lowering {"phase":"general-streams-relower","phase_ms":29616.3}';

void test("one lowering passes, and only the compiler's own messages are left to show", () => {
  assert.deepEqual(readLowering(`${LOAD}\n${EMIT}\n`), { messages: "", verdict: "once" });
  assert.deepEqual(readLowering(`note: a\n${LOAD}\nnote: b\n${EMIT}\n`), {
    messages: "note: a\nnote: b\n",
    verdict: "once",
  });
});

void test("the aborted pass and the second lowering each count as two lowerings", () => {
  for (const record of [ABORT, RELOWER, ABORT.replace(":", ": ")])
    assert.equal(readLowering(`${LOAD}\n${EMIT}\n${record}\n`).verdict, "twice", record);
});

void test("a program from the cache or a file was lowered before", () => {
  for (const phase of ["frontend-cache-hit", "unchanged-build-hit", "lowered-read"])
    assert.equal(readLowering(`scriptc timing {"phase":"${phase}"}\n`).verdict, "once", phase);
});

void test("output without lowering records is unknown, and stays as it was", () => {
  for (const stderr of ["", "note: a\n", "scriptc timing: 12 ms\n"])
    assert.deepEqual(readLowering(stderr), { messages: stderr, verdict: "unknown" });
  assert.equal(readLowering(`${LOAD}\n`).verdict, "unknown");
});

void test("the action names every refused use and its replacement", () => {
  for (const text of [
    "stdin.end(data)",
    "stdin.write(data, callback)",
    "child.stdout as a Readable",
    'child.stdout.on("error")',
    "child.stdout.destroy()",
    "for await",
    "stdin.write(data), then stdin.end()",
    'once("drain") or setImmediate',
    "keep the concrete child",
  ])
    assert.ok(STREAM_FLAGS_ACTION.includes(text), text);
});
