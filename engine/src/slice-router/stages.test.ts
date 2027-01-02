import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { approved, PROVEN } from "./stages.ts";

type Form = { args: string[]; stage?: number };
const fixture = new URL("./host-shape/must-answer.json", import.meta.url);

await test("hybrid approves exactly stage 1 and proven commands", () => {
  const forms = JSON.parse(readFileSync(fixture, "utf8")) as Form[];
  const proven = new Set(["check", "item", "log", "dispatch-check", "snapshot", "select", "scope"]);
  for (const { args, stage } of forms)
    assert.equal(approved(args), stage === 1 || proven.has(args[0] ?? ""), args.join(" "));
  for (const args of [
    ["check"],
    ["check", "--full"],
    ["item", "p.md", "a", "--state", "done"],
    ["log", "--event", "select"],
    ["dispatch-check", "--help"],
    ["dispatch-check", "--ref", "github.com/o/r#1", "--selection", "sel-1", "--final-review"],
    ["select", "--complexity", "standard", "--risk", "low"],
    ["scope", "--base", "main"],
  ])
    assert.equal(approved(args), true, args.join(" "));
  assert.deepEqual([...PROVEN], [...proven]);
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
