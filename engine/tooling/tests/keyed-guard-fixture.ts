import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { tree } from "../../src/slice-router/host-shape/tree.ts";
import { cwd, env, home, lock, receipt, root, state } from "./rpc-key-fixture.ts";
export { tree };
export function enableDaemon(): void {
  writeFileSync(join(home, "daemon.yaml"), "preferences:\n  daemon:\n    mode: on\n");
}
export const adapterCalled = (): boolean => existsSync(join(home, "adapter"));
export const files = (): string[] => readdirSync(root);
const cli = join(import.meta.dirname, "../../src/cli.ts");
export function rpc(req: unknown, extra: NodeJS.ProcessEnv, status: number): unknown {
  const done = spawnSync(process.execPath, [cli, "--rpc"], {
    cwd,
    env: { ...env, AO_NO_DAEMON: "1", ...extra },
    input: JSON.stringify(req),
    encoding: "utf8",
    timeout: 30000,
  });
  assert.equal(done.status, status, done.stderr + done.stdout);
  return JSON.parse(done.stdout) as unknown;
}
export function fault(kind: string): void {
  mkdirSync(root);
  if (kind === "directory") {
    mkdirSync(join(root, ".sweep.lock"));
    return;
  }
  const old = receipt("old");
  writeFileSync(old, "{}");
  utimesSync(old, 1, 1);
  if (kind === "receipt") chmodSync(old, 0);
  else writeFileSync(lock("old"), "", { mode: 0o400 });
}
export function untouched(): unknown {
  return {
    files: files(),
    plans: tree(join(state, "plans")),
    cwd: tree(cwd),
    adapter: adapterCalled(),
  };
}
