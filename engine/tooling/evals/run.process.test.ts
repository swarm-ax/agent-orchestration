import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import test from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../process-timeout.fixture.ts";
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

await test("a command that cannot start fails at once and leaves no timer behind", async (t) => {
  const armed = t.mock.method(globalThis, "setTimeout");
  const cleared = t.mock.method(globalThis, "clearTimeout");
  await assert.rejects(processAgent(["/nonexistent-adapter-binary"], 600_000)(request), action);
  const watchdog = armed.mock.calls.find(({ arguments: args }) => args[1] === 600_000);
  assert.ok(watchdog?.result);
  assert.ok(cleared.mock.calls.some(({ arguments: args }) => args[0] === watchdog.result));
});

await test("an adapter that exits non-zero is rejected even with a valid record", async () => {
  const command = script(
    'console.log(JSON.stringify({calls:[{kind:"cli",argv:["orch","select"]}]}));process.exitCode=1',
  );
  await assert.rejects(processAgent(command, 5000)(request), action);
});

await test("a timeout kills the adapter's descendants too", async () => {
  const pidFile = join(mkdtempSync(join(tmpdir(), "evals-pid-")), "pid");
  const command = ["sh", "-c", `sleep 30 & echo $! > ${pidFile}; wait`];
  await assert.rejects(processAgent(command, 300)(request), action);
  const pid = Number(readFileSync(pidFile, "utf8"));
  const deadline = Date.now() + 3000;
  let alive = true;
  while (alive && Date.now() < deadline) {
    try {
      process.kill(pid, 0);
      await new Promise((resolve) => setTimeout(resolve, 50));
    } catch {
      alive = false;
    }
  }
  assert.equal(alive, false);
});

await test("a record with a malformed call or a missing binary is rejected with an action line", async () => {
  const command = script("console.log(JSON.stringify({calls:[null]}))");
  await assert.rejects(processAgent(command, 5000)(request), action);
  await assert.rejects(
    processAgent(["/nonexistent-adapter-binary"], 5000)(request),
    (error: unknown) => action(error) && String(error).includes("could not start"),
  );
});

await test("records with a wrong field type are rejected instead of graded", async () => {
  for (const body of [
    '{calls:[{kind:"cli",argv:["orch","select"]}],files:{"plan.md":["done"]}}',
    '{calls:[{kind:"cli",argv:["orch"]}],tokens:"bogus"}',
    '{calls:[{kind:"cli"}]}',
    '{calls:[{kind:"mcp",tool:"orch_query"}]}',
  ])
    await assert.rejects(
      processAgent(script(`console.log(JSON.stringify(${body}))`), 5000)(request),
      action,
    );
});

await test("an interrupt stops the agent command instead of leaving it running", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "evals-marker-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const marker = join(dir, "pid");
  const command = script(
    `import { renameSync, writeFileSync } from "node:fs";
     const marker = ${JSON.stringify(marker)};
     writeFileSync(marker + ".tmp", String(process.pid));
     renameSync(marker + ".tmp", marker);
     setInterval(() => undefined, 1000);`,
  );
  const started = Promise.withResolvers<void>();
  const watcher = watch(dir, () => {
    if (existsSync(marker)) started.resolve();
  });
  watcher.once("error", started.reject);
  try {
    const running = processAgent(command, 20_000)(request);
    await Promise.race([started.promise, running]);
    const pid = Number(readFileSync(marker, "utf8"));
    assert.ok(Number.isSafeInteger(pid) && pid > 0, "expected a complete adapter PID");
    process.emit("SIGINT");
    await assert.rejects(running, /^Error: action: the run was interrupted/u);
    assert.throws(
      () => process.kill(pid, 0),
      { code: "ESRCH" },
      "the adapter survived the interrupt",
    );
  } finally {
    watcher.close();
  }
});

await test(
  "a descendant that keeps stdout open after the adapter exits cannot hang the trial",
  { timeout: PROCESS_HANG_TIMEOUT_MS },
  async (t) => {
    const command = script(`
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const helper = spawn("sleep", ["60"], { detached: true, stdio: ["ignore", 1, "ignore"] });
writeFileSync(process.argv[1] + ".pid", String(helper.pid));
helper.unref();
console.log(JSON.stringify({ calls: [] }));
`);
    const marker = command[1] + ".pid";
    t.after(() => {
      if (existsSync(marker)) process.kill(Number(readFileSync(marker, "utf8")));
    });
    const answer = await processAgent(command, 20_000)(request);
    assert.deepEqual(answer.calls, []);
    assert.doesNotThrow(
      () => process.kill(Number(readFileSync(marker, "utf8")), 0),
      "the trial returned while the descendant still held stdout",
    );
  },
);
