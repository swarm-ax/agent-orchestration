// Verification commands preserve Python stringification and JSON waiver types.
import assert from "node:assert/strict";
import { test } from "node:test";

import type { Row } from "./projection.ts";
import { ReviewInputError, verificationAction } from "./verification-hold.ts";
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

void test("a malformed hold fails before the fix command", () => {
  const rows: readonly Row[] = [
    { unexecuted: "lint" },
    { unexecuted: { lint: true } },
    { unexecuted: ["lint"], implementer: 7 },
    { unexecuted: ["lint"], base: 1, head: B },
    { unexecuted: ["lint"], base: A, head: ["b"] },
  ];
  for (const row of rows) {
    const asked: unknown[][] = [];
    const run = () => verificationAction(input({ allow_authorized_exception: true }, asked), row);
    const line = run();
    assert.ok(line.startsWith("hold required verification"));
    assert.deepEqual(asked, [[row.base ?? null, row.head ?? null]]);
    if (row.base === 1) assert.ok(line.includes('"base": 1'));
    if (row.implementer === 7) assert.ok(line.includes("--implementer 7"));
  }
  // Python reads the option only for a ranged row, after the fix command: its KeyError follows the
  // write, so check before it.
  const asked: unknown[][] = [];
  const ranged = { unexecuted: ["lint"], base: A, head: B };
  assert.throws(() => verificationAction(input({}, asked), ranged), ReviewInputError);
  assert.throws(
    () => verificationAction(input({}, asked), { unexecuted: ["lint", 1] }),
    ReviewInputError,
  );
  assert.deepEqual(asked, []);
  const unranged = verificationAction(input({}, asked), { unexecuted: ["lint"], head: B });
  assert.deepEqual([unranged.endsWith("record with <fix>"), asked], [true, [[null, B]]]);
});
