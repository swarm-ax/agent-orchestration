// Starts and probes a foreground daemon from the installed Node bundle.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { renameSync, symlinkSync } from "node:fs";
import { createConnection } from "node:net";

type Daemon = {
  child: ChildProcess;
  closed: Promise<unknown[]>;
  output: () => string;
  errors: () => string;
};

export const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));
export const healthReq = (id = 1, handshake?: Record<string, unknown>): string =>
  JSON.stringify({ jsonrpc: "2.0", id, method: "daemon.health", ...handshake }) + "\n";
export const rotate = (link: string, target: string): void => {
  symlinkSync(target, link + ".next");
  renameSync(link + ".next", link);
};

export async function bootDaemon(
  cmd: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  expectListening = true,
): Promise<Daemon> {
  const child = spawn(cmd, args, { env, cwd: env.HOME });
  let output = "";
  let errors = "";
  child.stdout.on("data", (text) => (output += String(text)));
  child.stderr.on("data", (text) => (errors += String(text)));
  const closed = once(child, "close", { signal: AbortSignal.timeout(15_000) }).catch(() =>
    assert.fail("the daemon is still running: " + output + errors),
  );
  if (expectListening) {
    for (let tries = 0; !output.includes("listening "); tries += 1) {
      assert.ok(tries < 300 && child.exitCode === null, "not started: " + output + errors);
      await sleep(50);
    }
  }
  return { child, closed, output: () => output, errors: () => errors };
}

export async function stopQuietly(child: ChildProcess): Promise<void> {
  if (child.exitCode === null && child.signalCode === null) {
    child.kill("SIGTERM");
    await once(child, "close");
  }
}

export function sendRaw(socketFile: string, payload: string): Promise<string> {
  return new Promise((resolve) => {
    const conn = createConnection(socketFile);
    let data = "";
    conn.on("data", (chunk) => {
      data += String(chunk);
      if (data.includes("\n")) {
        conn.end();
        resolve(data);
      }
    });
    conn.on("error", () => resolve(data));
    conn.on("close", () => resolve(data));
    conn.write(payload);
  });
}
