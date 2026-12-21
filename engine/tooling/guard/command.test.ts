import assert from "node:assert/strict";
import test from "node:test";

import fc from "fast-check";

import { guard } from "./command.ts";
import { polls, processCases, safe } from "./fixtures.ts";

for (const [expected, commands] of [
  ["allow", safe],
  ["process", processCases],
  ["poll", polls],
] as const) {
  await test(`${expected} (${commands.length})`, () => {
    for (const command of commands) assert.equal(guard(command), expected, command);
  });
}
await test("quoted data stays inert", () => {
  fc.assert(
    fc.property(fc.constantFrom(...processCases, ...polls), (command) => {
      assert.equal(guard("printf %s '" + command.replaceAll("'", "'\\''") + "'"), "allow");
    }),
  );
});
