import assert from "node:assert/strict";
import process from "node:process";
import test from "node:test";

import { runSupervisorCli } from "./lifecycle-commands.ts";

void test("supervise removes its signal listeners when spawn throws synchronously", async () => {
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  const before = signals.map((signal) => process.listenerCount(signal));
  // A NUL byte makes spawn throw ERR_INVALID_ARG_VALUE before any process starts.
  await assert.rejects(runSupervisorCli(["--", "bad\0command"]), { code: "ERR_INVALID_ARG_VALUE" });
  assert.deepEqual(
    signals.map((signal) => process.listenerCount(signal)),
    before,
  );
});
