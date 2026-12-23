// The verification hold's action where Python would not render it as TypeScript does: each such row
// defers before the fix command is asked, so a caller that renders it before the write leaves the
// ledger and its output to Python. The renderings themselves are compared with Python in
// verification-hold.process.test.ts.
import assert from "node:assert/strict";
import { test } from "node:test";

import type { Row } from "./projection.ts";
import { Defer } from "./report-text.ts";
import { verificationAction } from "./verification-hold.ts";
import type { VerificationInput } from "./verification-hold.ts";

const [A, B] = ["a".repeat(40), "b".repeat(40)];

function input(options: Row, asked: unknown[][]): VerificationInput {
  return {
    a: { ref: "PR-1" },
    repoDir: "/w",
    repo: "o-r",
    ref: "PR-1",
    assets: "/assets.yaml",
    options,
    fixCommand: (base, head) => (asked.push([base, head]), "<fix>"),
  };
}

void test("a hold Python would render otherwise defers before the fix command", () => {
  const rows: readonly Row[] = [
    { unexecuted: "lint" },
    { unexecuted: { lint: true } },
    { unexecuted: ["lint", 1] },
    { unexecuted: ["lint"], implementer: 7 },
    { unexecuted: ["lint"], base: 1, head: B },
    { unexecuted: ["lint"], base: A, head: ["b"] },
  ];
  for (const row of rows) {
    const asked: unknown[][] = [];
    const run = () => verificationAction(input({ allow_authorized_exception: true }, asked), row);
    assert.throws(run, Defer, JSON.stringify(row));
    assert.deepEqual(asked, [], JSON.stringify(row));
  }
  // Python reads the option only for a ranged row, after the fix command: its KeyError follows the
  // write, so the port defers before it.
  const asked: unknown[][] = [];
  const ranged = { unexecuted: ["lint"], base: A, head: B };
  assert.throws(() => verificationAction(input({}, asked), ranged), Defer);
  assert.deepEqual(asked, []);
  const unranged = verificationAction(input({}, asked), { unexecuted: ["lint"], head: B });
  assert.deepEqual([unranged.endsWith("record with <fix>"), asked], [true, [[null, B]]]);
});
