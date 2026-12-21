import assert from "node:assert/strict";
import test from "node:test";

import { guard } from "./command.ts";
import { polls, processCases, safe } from "./fixtures.ts";
import base from "./guard-base.json" with { type: "json" };
import { decidePreToolUse } from "./hook.ts";

const event = (command: unknown, tool_name: unknown = "Bash") =>
  JSON.stringify({ tool_name, tool_input: { command } });

void test("pre-tool-use decisions follow the guard verdict for Bash and Monitor", () => {
  const corpus = [...safe, ...processCases, ...polls, ...base.map((sample) => sample.text)];
  for (const tool of ["Bash", "Monitor"]) {
    for (const command of corpus) {
      for (const env of [{}, { AO_GITHUB_POLL: "user-requested" }]) {
        const verdict = guard(command, env.AO_GITHUB_POLL === "user-requested");
        const decision = decidePreToolUse(event(command, tool), env);
        assert.equal(decision.status, verdict === "allow" ? 0 : 2, command);
        assert.equal(decision.message === "", verdict === "allow", command);
      }
    }
  }
});

void test("safe suite has no false positives and unsafe suites always block", () => {
  for (const command of safe) assert.equal(decidePreToolUse(event(command), {}).status, 0);
  for (const command of [...processCases, ...polls]) {
    assert.equal(decidePreToolUse(event(command), {}).status, 2, command);
  }
  assert.match(decidePreToolUse(event("pkill node"), {}).message, /AO_CMD_GUARD=0/u);
  assert.match(decidePreToolUse(event("gh run watch"), {}).message, /AO_GITHUB_POLL/u);
});

void test("unrelated tools and malformed events fail open", () => {
  for (const input of [
    "",
    "{broken",
    "null",
    "[]",
    "42",
    event("pkill node", "Edit"),
    event(42),
    JSON.stringify({ tool_name: "Bash" }),
    JSON.stringify({ tool_name: "Bash", tool_input: null }),
  ]) {
    assert.deepEqual(decidePreToolUse(input, {}), { status: 0, message: "" }, input);
  }
});
