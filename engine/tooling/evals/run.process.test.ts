import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import test from "node:test";

import { processAgent } from "./run.ts";

function script(body: string): string[] {
  const path = join(mkdtempSync(join(tmpdir(), "evals-agent-")), "agent.mjs");
  writeFileSync(path, body);
  return [process.execPath, path];
}

const request = { scenario: "a", mode: "cli" as const, prompt: "p", trial: 1 };
const action = (error: unknown) => error instanceof Error && error.message.startsWith("action: ");

await test("the agent command gets the request on stdin and its JSON record comes back tagged", async () => {
  const command = script(
    'let t="";process.stdin.on("data",c=>t+=c).on("end",()=>{const r=JSON.parse(t);console.log(JSON.stringify({calls:[{kind:"cli",argv:["orch",r.prompt]}],tokens:7}))})',
  );
  const answer = await processAgent(command, 5000)(request);
  assert.deepEqual(answer, {
    calls: [{ kind: "cli", argv: ["orch", "p"] }],
    tokens: 7,
    scenario: "a",
    mode: "cli",
  });
});

await test("an unreadable record or a hung agent fails with the next action", async () => {
  await assert.rejects(processAgent(script('console.log("nope")'), 5000)(request), action);
  await assert.rejects(
    processAgent(script("setInterval(() => undefined, 1000)"), 300)(request),
    action,
  );
});

await test("a command that cannot start fails at once and leaves no timer behind", async () => {
  const started = Date.now();
  await assert.rejects(processAgent(["/nonexistent-adapter-binary"], 600_000)(request));
  assert.ok(Date.now() - started < 5000);
});
