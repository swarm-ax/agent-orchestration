import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";

import { reviewsLockPath } from "../../../src/commands/landing/forge/state-files.ts";
import {
  createProbeFixture,
  gitCommonConfig,
  initPermanentLock,
  injectMutations,
} from "./g1-lock-fixture.ts";

type Fixture = ReturnType<typeof createProbeFixture>;
type Measurements = {
  holds: number[];
  invalidations: number;
  exitCode: number | null;
  defers: number;
  injections: string[];
  output: string;
};
function countDefers(fix: Fixture): number {
  const dir = join(fix.stateDir, "agent-orchestration", "engine-calls");
  if (!existsSync(dir)) return 0;
  let count = 0;
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".jsonl")) continue;
    for (const line of readFileSync(join(dir, name), "utf8").split("\n"))
      if (line && typeof (JSON.parse(line) as { defer?: unknown }).defer === "string") count++;
  }
  return count;
}

async function contend(fix: Fixture, holdMs: number): Promise<Measurements> {
  const path = reviewsLockPath(fix.ledger);
  const config = gitCommonConfig(fix.repoDir);
  initPermanentLock(path);
  const db = new DatabaseSync(path);
  const [bin, ...args] = fix.defaultCommand;
  const observer = import.meta.url;
  writeFileSync(join(fix.root, "python3"), "#!/bin/sh\nexit 97\n", { mode: 0o755 });
  db.exec("PRAGMA journal_mode=DELETE; BEGIN EXCLUSIVE");
  const child = spawn(bin ?? process.execPath, ["--import", observer, ...args], {
    cwd: fix.cwd,
    env: { ...fix.env, G1_LOCK: path, PATH: `${fix.root}:${fix.env.PATH ?? ""}` },
    timeout: holdMs + 30000,
  });
  let output = "";
  for (const stream of [child.stdout, child.stderr])
    stream.on("data", (chunk: Buffer) => {
      output += chunk.toString();
    });
  const exited = new Promise<number | null>((res, rej) => {
    child.once("error", rej);
    child.once("close", res);
  });
  let injections: string[];
  try {
    // Do not inject until the command has prepared its journal and reached SQLite.
    const deadline = Date.now() + 15000;
    while (!existsSync(path + ".waiting")) {
      if (child.exitCode !== null || Date.now() > deadline)
        throw new Error("no lock attempt: " + output);
      await delay(10);
    }
    const start = globalThis.performance.now();
    injections = injectMutations(fix.ledger, fix.plansDir, config);
    await delay(Math.max(0, Math.ceil(holdMs - (globalThis.performance.now() - start))));
  } catch (error) {
    child.kill();
    await exited;
    throw error;
  } finally {
    db.exec("ROLLBACK");
    db.close();
  }
  const exitCode = await exited;
  const { holds, invalidations } = JSON.parse(readFileSync(path + ".report", "utf8")) as {
    holds: number[];
    invalidations: number;
  };
  const defers = Math.max(countDefers(fix), exitCode === 97 ? 1 : 0);
  return { holds, invalidations, exitCode, defers, injections, output };
}

export async function measureContention(
  fixture: "select" | "dispatch-check",
  holdMs = 5000,
): Promise<Measurements> {
  const fix = createProbeFixture(fixture);
  try {
    return await contend(fix, holdMs);
  } finally {
    rmSync(fix.root, { recursive: true, force: true });
  }
}

if (process.env["G1_LOCK"] !== undefined) await import("./g1-lock-observer.ts");
