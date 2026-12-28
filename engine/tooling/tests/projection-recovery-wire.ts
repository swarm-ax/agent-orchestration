import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

import { isEntry } from "../../src/projection/fold.ts";
import { assemble, frames } from "../../src/projection/frames.ts";

const FIXTURE = fileURLToPath(new URL("../../src/index-store/fixture.ts", import.meta.url));
export const PRIVATE_UMASK = "--import=data:text/javascript,process.umask(0o077)";
export const BOOT = { kind: "test", value: "recovery" };
export type Box = { ledger: string; cache: string };

export type Helper = {
  send: (message: object) => void;
  receive: () => Promise<Record<string, unknown>>;
  kill: () => void;
};

export async function withHelper<T>(
  box: Box,
  use: (helper: Helper) => Promise<T>,
  env: NodeJS.ProcessEnv = {},
  crash = false,
): Promise<T> {
  const id = randomUUID().replaceAll("-", "");
  let turn = 0;
  let stderr = "";
  const child = spawn(process.execPath, [PRIVATE_UMASK, FIXTURE, box.ledger, box.cache, id], {
    env: { ...process.env, TEST_BOOT: BOOT.value, TEST_PHASE: "", TEST_ERROR: undefined, ...env },
    stdio: ["pipe", "pipe", "pipe"],
    timeout: 12000,
    killSignal: "SIGKILL",
  });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
  child.on("error", (error) => (stderr += String(error)));
  child.stdin.on("error", (error) => (stderr += String(error)));
  const closed = new Promise((resolve) => {
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
  const output = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const lines = output[Symbol.asyncIterator]();
  async function line() {
    const next = await lines.next();
    assert.equal(next.done, false, `Projection helper closed early: ${stderr}`);
    return next.value;
  }
  const helper: Helper = {
    send(message) {
      const token = `${id}-${turn++}`;
      child.stdin.write(frames(token, Buffer.from(JSON.stringify(message))).join("\n") + "\n");
    },
    async receive() {
      const parts = [await line()];
      const first: unknown = JSON.parse(parts[0] ?? "");
      assert.ok(isEntry(first) && typeof first.count === "number");
      assert.ok(Number.isInteger(first.count) && first.count >= 1 && first.count <= 1000);
      while (parts.length < first.count) parts.push(await line());
      const response: unknown = JSON.parse(assemble(`${id}-${turn++}`, parts).toString("utf8"));
      assert.ok(isEntry(response));
      return response;
    },
    kill() {
      assert.ok(child.kill("SIGKILL"));
    },
  };
  try {
    const result = await use(helper);
    child.stdin.end();
    assert.deepEqual(
      await closed,
      crash ? { code: null, signal: "SIGKILL" } : { code: 0, signal: null },
      stderr,
    );
    return result;
  } finally {
    output.close();
    child.stdin.destroy();
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await closed;
  }
}
