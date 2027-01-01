import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess, type SpawnSyncReturns } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { PROCESS_HANG_TIMEOUT_MS } from "../../tooling/process-timeout.fixture.ts";
import { stateDir } from "./state-dir.ts";

export const CLI = fileURLToPath(new URL("../cli.ts", import.meta.url));

export function fixture(
  t: TestContext,
  gh: string,
): {
  home: string;
  dir: string;
  env: NodeJS.ProcessEnv;
  run(argv: string[], entry?: string, nodeArgs?: string[]): SpawnSyncReturns<string>;
  start(entry: string, stderr?: string[]): ChildProcess;
} {
  const home = mkdtempSync(join(tmpdir(), "ao-queue-service-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env: NodeJS.ProcessEnv = {
    HOME: home,
    PATH: `${home}${delimiter}/usr/bin${delimiter}/bin`,
  };
  const dir = stateDir(env);
  assert.ok(dir !== undefined);
  writeFileSync(join(home, "gh"), `#!/bin/sh\n${gh}\n`, { mode: 0o755 });
  const args = (entry: string, argv: string[]) => [entry, "queue-watch", ...argv];
  const run = (argv: string[], entry = CLI, nodeArgs: string[] = []) =>
    spawnSync(process.execPath, [...nodeArgs, ...args(entry, argv)], {
      env,
      encoding: "utf8",
      timeout: PROCESS_HANG_TIMEOUT_MS,
    });
  const start = (entry: string, stderr?: string[]) => {
    const child = spawn(process.execPath, args(entry, ["serve"]), {
      env,
      stdio: ["ignore", "ignore", stderr === undefined ? "ignore" : "pipe"],
    });
    child.stderr?.on("data", (chunk: Buffer) => stderr?.push(chunk.toString("utf8")));
    t.after(() => {
      child.kill("SIGKILL");
    });
    return child;
  };
  return { home, dir, env, run, start };
}

export async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 300 && !check(); i++) await delay(10);
  assert.ok(check(), "service did not reach the expected state");
}
