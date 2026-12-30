import type { spawnSync, SpawnSyncReturns } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import type { TestContext } from "node:test";

export const NATIVE_ENTRY = join(import.meta.dirname, "..", "..", "native.ts");

export function assetsYaml(
  plansDir: string,
  snapshotCmd?: string[],
  extra: string[] = [],
  providerLines: string[] = ["  - id: claude-1", "    status: available"],
): string {
  return (
    [
      "preferences:",
      "  tick:",
      "    sources: local",
      "  fleet:",
      "    supervisor: 'on'",
      `    supervisor_plans_dirs: [${JSON.stringify(plansDir)}]`,
      ...(snapshotCmd
        ? ["  supervision:", `    snapshot_command: ${JSON.stringify(snapshotCmd)}`]
        : []),
      ...extra,
      "providers:",
      ...providerLines,
    ].join("\n") + "\n"
  );
}

export function makeEnv(
  t: TestContext,
  opts: {
    snapshotCmd?: string[];
    assetsYaml?: string;
    plan?: string;
    planName?: string;
    threadId?: string | null;
    extraEnv?: Record<string, string | undefined>;
  } = {},
): { dir: string; configDir: string; plansDir: string; stateDir: string; env: NodeJS.ProcessEnv } {
  const dir = mkdtempSync(join(tmpdir(), "ao-hook-stop-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const configDir = join(dir, ".config", "agent-orchestration");
  const plansDir = join(configDir, "plans");
  const stateDir = join(dir, "state");
  mkdirSync(plansDir, { recursive: true });
  mkdirSync(stateDir);

  writeFileSync(
    join(configDir, "assets.yaml"),
    opts.assetsYaml ?? assetsYaml(plansDir, opts.snapshotCmd),
    "utf8",
  );

  if (opts.plan !== undefined) {
    writeFileSync(join(plansDir, opts.planName ?? "p-one.md"), opts.plan, "utf8");
  }

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: dir,
    XDG_CONFIG_HOME: join(dir, ".config"),
    XDG_STATE_HOME: stateDir,
    PATH: process.env.PATH,
  };
  delete env.AO_HOOK_STOP;
  delete env.AO_ASSETS;
  if (opts.threadId === null) delete env.T3CODE_THREAD_ID;
  else env.T3CODE_THREAD_ID = opts.threadId ?? "t-owner-1";
  if (opts.extraEnv) {
    for (const [k, v] of Object.entries(opts.extraEnv)) {
      if (v === undefined) delete env[k];
      else env[k] = v;
    }
  }
  return { dir, configDir, plansDir, stateDir, env };
}

export function writeStubSnapshot(dir: string, scriptBody: string): string[] {
  const path = join(dir, "stub-snapshot.mjs");
  writeFileSync(path, `#!/usr/bin/env node\n${scriptBody}\n`, "utf8");
  chmodSync(path, 0o755);
  return [process.execPath, path];
}

export function contractJson(
  threadId: string,
  overrides: Record<string, unknown> = {},
  now = new Date().toISOString(),
): string {
  return JSON.stringify({
    schema: 1,
    source: { kind: "stub", version: "1", complete: true },
    takenAt: now,
    threads: [
      {
        id: threadId,
        status: "waiting",
        blockedOnWait: false,
        waitingForInput: false,
        updatedAt: now,
        pendingTasks: [{ id: "m-1", kind: "monitor", awaited: true }],
        children: [],
        ...overrides,
      },
    ],
  });
}

export function hookRunner(spawn: typeof spawnSync) {
  return (env: NodeJS.ProcessEnv, input: string, args: string[] = []): SpawnSyncReturns<string> =>
    spawn(process.execPath, [NATIVE_ENTRY, "hook", "stop", ...args], {
      input,
      encoding: "utf8",
      env,
      timeout: 15_000,
    });
}

export const OWN_PLAN_READY = `# Plan one

## Current state

- Owner thread: t-owner-1

### Items

| ID | State | Needs owner | Threads | After |
| --- | --- | --- | --- | --- |
| I1 | in progress | no | t-owner-1 | |
| I2 | pending | no | | |
`;

/** One synthetic `t3_thread_read` page; items are numbered in order from position 0. */
export function t3Feed(threadId: string, items: Record<string, unknown>[]): string {
  return JSON.stringify({
    thread: { threadId },
    items: items.map((item, position) => ({ position, ...item })),
    hasMore: false,
  });
}

export const ownerMessage = (
  text: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> => ({
  type: "user_message",
  createdBy: "user",
  creationSource: "web",
  text,
  updatedAt: new Date().toISOString(),
  ...extra,
});

export const assistantMessage = (text: string): Record<string, unknown> => ({
  type: "assistant_message",
  text,
});

export const SETTLED_FEED = [ownerMessage("synthetic-private-order"), assistantMessage("done")];
