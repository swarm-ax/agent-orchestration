import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { approved, PROVEN } from "./stages.ts";

type Form = { args: string[]; stage?: number };
const fixture = new URL("./host-shape/must-answer.json", import.meta.url);

await test("hybrid approves exactly stage 1 and released commands", () => {
  const forms = JSON.parse(readFileSync(fixture, "utf8")) as Form[];
  for (const { args, stage } of forms)
    assert.equal(approved(args), stage === 1 || args[0] === "check", args.join(" "));
  assert.equal(approved(["check"]), true);
  assert.equal(approved(["check", "--full"]), true);
  assert.deepEqual([...PROVEN], ["check"]);
});

await test("an unknown command or form is not approved", () => {
  for (const args of [
    [],
    ["constructor"],
    ["__proto__"],
    ["policy", "--ch"],
    ["policy", "--check=yes"],
    ["operator-turn"],
    ["operator-turn", "--resource", "status", "acquire"],
  ])
    assert.equal(approved(args), false, args.join(" "));
});
