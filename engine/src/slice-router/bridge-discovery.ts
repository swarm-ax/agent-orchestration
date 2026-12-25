import { writeSync } from "node:fs";
import process from "node:process";

import type { ReadBytes, YamlMap, YamlValue } from "../core/entry.ts";
import { lossy, lossyEnvironment } from "../dispatcher.ts";
import { admitDiscovery, tryLoadAssetsMap, type DiscoveryEnv } from "../host/discovery-guard.ts";
import { runtimeSettings } from "./router.ts";

export type BridgeArgvResult =
  | { status: "exit"; code: number }
  | { status: "run"; argv: string[]; pythonPrefix?: readonly string[] | undefined };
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
function splitLeadingHarness(argv: readonly string[]): {
  command?: string | undefined;
  subArgv: readonly string[];
  globalHarness?: string | undefined;
} {
  let i = 0;
  let globalHarness: string | undefined;
  while (i < argv.length) {
    const t = argv[i] ?? "";
    const eq = t.indexOf("=");
    const name = eq < 0 ? t : t.slice(0, eq);
    if (name.startsWith("--") && name.length >= 4 && "--harness".startsWith(name)) {
      globalHarness = eq >= 0 ? t.slice(eq + 1) : argv[i + 1];
      i += eq >= 0 ? 1 : 2;
      continue;
    }
    break;
  }
  return { command: argv[i], subArgv: argv.slice(i + 1), globalHarness };
}

let lastWire: { argv: readonly string[]; res: BridgeArgvResult } | undefined;

function bridgeGate(
  argv: readonly string[],
  command: string | undefined,
  env: DiscoveryEnv,
  cwd: string,
  read?: ReadBytes,
): { skip: true } | { skip: false; assets: YamlMap | undefined } {
  if (command === undefined || command === "check" || argv.some(lossy) || lossyEnvironment())
    return { skip: true };
  const assets = tryLoadAssetsMap(env, cwd, undefined, read);
  const prefs = assets?.get("preferences");
  const rt = prefs instanceof Map ? prefs.get("runtime") : undefined;
  const ov = rt instanceof Map ? rt.get("slice_overrides") : undefined;
  if (ov instanceof Map && ov.get(command) === "python") return { skip: true };
  const settings = runtimeSettings(assets !== undefined ? toPlain(assets) : undefined, env);
  if (settings.error !== null || settings.engine === "python") return { skip: true };
  return { skip: false, assets };
}

function runBridge(
  argv: readonly string[],
  opts: BridgeOptions & { env: DiscoveryEnv; cwd: string },
): BridgeArgvResult {
  const { command, subArgv, globalHarness } = splitLeadingHarness(argv);
  const gate = bridgeGate(argv, command, opts.env, opts.cwd, opts.read);
  if (gate.skip || command === undefined) return { status: "run", argv: [...argv] };
  const admitted = admitDiscovery({
    command,
    argv: subArgv,
    env: opts.env,
    cwd: opts.cwd,
    globalHarness,
    assets: gate.assets,
    read: opts.read,
  });
  const emit = (fn: ((t: string) => void) | undefined, fd: 1 | 2, s: string): void => {
    if (fn !== undefined) fn(s);
    else if (s !== "") writeSync(fd, s);
  };
  if (admitted.kind === "held") {
    emit(opts.stdout, 1, admitted.stdout);
    emit(opts.stderr, 2, admitted.stderr);
    return { status: "exit", code: admitted.exitCode };
  }
  if (admitted.kind === "admitted" && admitted.offlineNote !== undefined)
    emit(opts.stderr, 2, admitted.offlineNote);
  if (
    admitted.kind === "admitted" &&
    admitted.event === "admit_cache" &&
    admitted.cachePath !== undefined
  ) {
    const needPrefix =
      admitted.harness !== undefined &&
      admitted.harness !== "t3" &&
      globalHarness === undefined &&
      (opts.env.AGENT_ORCHESTRATION_HARNESS ?? "").trim() === "";
    const sep = argv.indexOf("--");
    const next =
      sep < 0
        ? [...argv, "--available", `@${admitted.cachePath}`]
        : [...argv.slice(0, sep), "--available", `@${admitted.cachePath}`, ...argv.slice(sep)];
    return {
      status: "run",
      argv: next,
      ...(needPrefix ? { pythonPrefix: ["--harness", admitted.harness as string] } : {}),
    };
  }
  return { status: "run", argv: [...argv] };
}

export function applyDiscoveryBridge(
  argv: readonly string[],
  opts: BridgeOptions & { env: DiscoveryEnv; cwd: string },
): BridgeArgvResult {
  const res = runBridge(argv, opts);
  lastWire = { argv, res };
  return res;
}

export function prepareBridgeArgv(
  argv: readonly string[],
  opts: BridgeOptions = {},
): BridgeArgvResult {
  let res: BridgeArgvResult;
  if (lastWire?.argv === argv) {
    res = lastWire.res;
    lastWire = undefined;
  } else {
    lastWire = undefined;
    res = runBridge(argv, {
      ...opts,
      env: opts.env ?? process.env,
      cwd: opts.cwd ?? process.cwd(),
    });
  }
  return res.status === "run" && res.pythonPrefix !== undefined
    ? { status: "run", argv: [...res.pythonPrefix, ...res.argv] }
    : res;
}
