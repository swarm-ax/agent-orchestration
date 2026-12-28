// Reviewer `select` over adjudicated rounds against `orch.py`: the same answer and receipt, or a
// defer that writes nothing.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";

import {
  ACCEPTED,
  boxed,
  REFUSED,
  round,
  type Ledger,
} from "../../tooling/parity/adjudication-fixture.ts";
import { pythonSelect, taken } from "../../tooling/parity/select-journal-fixture.ts";
import { resetWrite, writeGuard } from "../slice-router/wrote.ts";
import { runSelect } from "./entry.ts";

const SELECT = [
  ..."--role reviewer --implementer claude-opus-5-5 --complexity standard --risk low".split(" "),
  "--ref",
  "item-7",
  "--run-id",
  "turn-1",
  "--available",
  "claude:claude-sonnet-5-5,codex:gpt-6-2-sol",
];

function selecting(given: Ledger) {
  return boxed(given, (box) => {
    const before = readFileSync(box.ledger, "utf8");
    resetWrite();
    const result = runSelect(SELECT, box.env);
    if (result.kind === "defer") {
      assert.equal(readFileSync(box.ledger, "utf8"), before);
      assert.equal(writeGuard(["select", ...SELECT]), undefined);
      assert.ok(!existsSync(join(dirname(box.ledger), "reviews.lock.sqlite")));
    }
    const answered =
      result.kind === "handled"
        ? taken(box, before, {
            exit: result.exitCode,
            stdout: result.stdout,
            stderr: result.stderr,
          })
        : undefined;
    const done = pythonSelect(box, SELECT);
    const real = taken(box, before, {
      exit: done.status,
      stdout: done.stdout,
      stderr: done.stderr,
    });
    return { result, answered, real };
  });
}

for (const [name, given] of Object.entries(ACCEPTED))
  for (const count of [1, 3])
    await test(`select: ${name}, ${count} of 3 rounds`, () => {
      const more = Array.from({ length: count - 1 }, (_, at) => round(`run-${at + 1}0`));
      const { result, answered, real } = selecting({
        rounds: [...given.rounds, ...more],
        events: given.events,
      });
      assert.equal(result.kind, "handled", JSON.stringify(result));
      assert.deepEqual(answered, real);
      assert.equal(real.exit, count === 3 ? 3 : 0, real.stdout + real.stderr);
      assert.ok(
        real.stdout.includes(count === 3 ? "review-round --cap " : "action: dispatch "),
        real.stdout,
      );
    });

for (const [name, given] of Object.entries(REFUSED))
  await test(`select defers: ${name}`, () => {
    const { result, real } = selecting(given);
    assert.equal(result.kind, "defer", JSON.stringify(result));
    // Python's `select` reads compacted rows, which drop an injected field: it answers there.
    const dispatches = name === "injected dispositions";
    assert.equal(real.rows.length, dispatches ? 1 : 0, real.stdout);
    if (dispatches) return;
    // The fallback answers with the refusal the native read reaches.
    assert.equal(real.exit, 1, real.stdout);
    assert.ok(real.stdout.startsWith("action: restore "), real.stdout);
    assert.ok(real.stdout.endsWith(" and rerun land-check\n"), real.stdout);
  });
