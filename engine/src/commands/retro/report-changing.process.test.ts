// The `retro-check` report of a ledger another process appends to, and of one too big to keep.
import assert from "node:assert/strict";
import fs, { appendFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import test from "node:test";

import {
  binary,
  defers,
  ledger,
  line,
  LIVE,
  onHost,
  type Host,
} from "./report-harness.process.test.ts";

const APP = ["--repo", "app"];
const original = fs.readSync;
/** Only this process can be made to append in between. */
const skip = binary !== "";
const note = (size: number): string => line({ event: "note", text: "x".repeat(size) });

/** Appends `text` right after the first ledger read for which `when` holds of its byte count. */
const appending =
  (when: (read: number) => boolean, text: string): NonNullable<Host["meanwhile"]> =>
  (home, run) => {
    let written = false;
    fs.readSync = ((...args: Parameters<typeof original>) => {
      const read = original(...args);
      if (!written && when(read)) {
        written = true;
        appendFileSync(join(home, "ledger.jsonl"), text);
      }
      return read;
    }) as typeof fs.readSync;
    syncBuiltinESMExports();
    try {
      return run();
    } finally {
      fs.readSync = original;
      syncBuiltinESMExports();
      assert.ok(written, "the ledger must change during the read");
    }
  };

for (const [name, when] of [
  ["while the first read goes on", (read) => read > 1000],
  ["between the two reads", (read) => read === 0],
] satisfies [string, (read: number) => boolean][])
  await test(
    `retro-check report: a retro that starts ${name} is seen by every part`,
    { skip },
    () =>
      onHost(
        APP,
        { ...ledger(note(5_000_000)), meanwhile: appending(when, LIVE) },
        ({ port, python }) => {
          const { status, stdout, stderr } = python();
          assert.deepEqual(port, { status: "handled", exitCode: status, stdout, stderr });
          assert.equal(
            stdout,
            "action: retro already running (started 2026-01-10T07:00:00+00:00)\n",
          );
        },
      ),
  );

await test(
  "retro-check report: friction appended between the reads goes to the ranking",
  { skip },
  () => {
    const friction = line({ event: "friction", severity: "P2" });
    onHost(
      APP,
      { ...ledger(note(10)), meanwhile: appending((read) => read === 0, friction) },
      ({ port }) =>
        assert.deepEqual(port, { status: "defer", reason: "backlog advice needs the ranking" }),
    );
  },
);

await defers([
  [
    "rows past the memory limit",
    APP,
    ledger(note(33 * 1024 * 1024), note(33 * 1024 * 1024)),
    "ledger keeps too much in memory",
  ],
]);
