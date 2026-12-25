import { writeSync } from "node:fs";
import process from "node:process";

import type { ReadBytes, YamlValue } from "../core/entry.ts";
import { lossy, lossyEnvironment } from "../dispatcher.ts";
import { admitDiscovery, tryLoadAssetsMap, type DiscoveryEnv } from "../host/discovery-guard.ts";
import { runtimeSettings } from "./router.ts";

export type BridgeArgvResult = { status: "exit"; code: number } | { status: "run"; argv: string[] };

export type BridgeOptions = {
  env?: DiscoveryEnv | undefined;
  cwd?: string | undefined;
  read?: ReadBytes | undefined;
  stdout?: ((text: string) => void) | undefined;
  stderr?: ((text: string) => void) | undefined;
};

function toPlain(value: YamlValue): unknown {
  if (value instanceof Map) {
    const out: [string, unknown][] = [];
    for (const [k, v] of value) out.push([k, toPlain(v)]);
    return Object.fromEntries(out);
  }
  return Array.isArray(value) ? value.map(toPlain) : value;
}

export function applyDiscoveryBridge(
  argv: readonly string[],
  opts: {
    env: DiscoveryEnv;
    cwd: string;
    read?: ReadBytes | undefined;
    stdout?: ((text: string) => void) | undefined;
    stderr?: ((text: string) => void) | undefined;
  },
): BridgeArgvResult {
  const command = argv[0];
  if (command === undefined) return { status: "run", argv: [...argv] };
  const admitted = admitDiscovery({
    command,
    argv: argv.slice(1),
    env: opts.env,
    cwd: opts.cwd,
    read: opts.read,
  });
  if (admitted.kind === "held") {
    if (opts.stdout !== undefined) opts.stdout(admitted.stdout);
    else if (admitted.stdout !== "") writeSync(1, admitted.stdout);
    if (opts.stderr !== undefined) opts.stderr(admitted.stderr);
    else if (admitted.stderr !== "") writeSync(2, admitted.stderr);
    return { status: "exit", code: admitted.exitCode };
  }
  if (
    admitted.kind === "admitted" &&
    admitted.event === "admit_cache" &&
    admitted.cachePath !== undefined
  ) {
    if (admitted.offlineNote !== undefined) {
      if (opts.stderr !== undefined) opts.stderr(admitted.offlineNote);
      else writeSync(2, admitted.offlineNote);
    }
    return { status: "run", argv: [...argv, "--available", `@${admitted.cachePath}`] };
  }
  return { status: "run", argv: [...argv] };
}

export function prepareBridgeArgv(
  argv: readonly string[],
  opts: BridgeOptions = {},
): BridgeArgvResult {
  const env = opts.env ?? process.env;
  if (argv.some(lossy) || lossyEnvironment()) return { status: "run", argv: [...argv] };
  const cwd = opts.cwd ?? process.cwd();
  const assets = tryLoadAssetsMap(env, cwd, undefined, opts.read);
  if (assets === undefined) return { status: "run", argv: [...argv] };
  const settings = runtimeSettings(toPlain(assets), env);
  if (settings.error !== null || settings.engine === "python")
    return { status: "run", argv: [...argv] };
  return applyDiscoveryBridge(argv, {
    env,
    cwd,
    read: opts.read,
    stdout: opts.stdout,
    stderr: opts.stderr,
  });
}
