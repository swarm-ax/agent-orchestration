import * as fs from "node:fs";
import process from "node:process";

import { shellQuote } from "../commands-dispatch/pycompat.ts";
import { isGuardedCommandValid } from "../commands/shared/namespace.ts";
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

const MAX_ASSETS_BYTES = 1024 * 1024;
const BRIDGE_COMMANDS: ReadonlySet<string> = new Set(
  "select launch escalate defer exhaust rebalance land-check followups probe pause board report review-round".split(
    " ",
  ),
);

function toPlain(value: YamlValue): unknown {
  if (value instanceof Map) {
    const out: [string, unknown][] = [];
    for (const [k, v] of value) out.push([k, toPlain(v)]);
    return Object.fromEntries(out);
  }
  return Array.isArray(value) ? value.map(toPlain) : value;
}

/** Regular-file reader matching `wire.ts`: `undefined` on ENOENT, throws on dirs/FIFOs/unreadable. */
function readAssetsBytes(full: string): Uint8Array | undefined {
  let fd: number | undefined;
  try {
    const s = fs.statSync(full);
    if (!s.isFile() || s.size > MAX_ASSETS_BYTES) throw new Error("assets path is not readable");
    fd = fs.openSync(full, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    const f = fs.fstatSync(fd);
    if (!f.isFile() || f.size > MAX_ASSETS_BYTES) throw new Error("assets path is not readable");
    return fs.readFileSync(fd);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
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

function scanAssetsFlag(
  argv: readonly string[],
): { present: false } | { present: true; path: string | undefined } {
  let seen = false;
  let path: string | undefined;
  for (let i = 0; i < argv.length && argv[i] !== "--"; i++) {
    const t = argv[i] ?? "";
    const eq = t.indexOf("=");
    const name = eq < 0 ? t : t.slice(0, eq);
    if (!name.startsWith("--") || name.length < 4 || !"--assets".startsWith(name)) continue;
    seen = true;
    const raw = eq >= 0 ? t.slice(eq + 1) : argv[i + 1];
    if (eq < 0 && (raw === undefined || raw.startsWith("-")))
      return { present: true, path: undefined };
    if (eq < 0) i++;
    path = raw !== undefined && raw.trim() !== "" ? raw : undefined;
  }
  return seen ? { present: true, path } : { present: false };
}

let lastWire:
  | { argv: readonly string[]; env: DiscoveryEnv; cwd: string; res: BridgeArgvResult }
  | undefined;

function bridgeGate(
  argv: readonly string[],
  command: string | undefined,
  env: DiscoveryEnv,
  cwd: string,
  read: ReadBytes,
): { skip: true } | { skip: false; assets: YamlMap } {
  if (
    command === undefined ||
    !BRIDGE_COMMANDS.has(command) ||
    argv.some(lossy) ||
    lossyEnvironment()
  )
    return { skip: true };
  const assets = tryLoadAssetsMap(env, cwd, undefined, read);
  if (assets === undefined) return { skip: true };
  const prefs = assets.get("preferences");
  const rt = prefs instanceof Map ? prefs.get("runtime") : undefined;
  const ov = rt instanceof Map ? rt.get("slice_overrides") : undefined;
  if (ov !== undefined && ov !== null) {
    if (!(ov instanceof Map)) return { skip: true };
    const pin = ov.get(command);
    if (pin !== undefined && pin !== "native" && pin !== "node") return { skip: true };
  }
  const settings = runtimeSettings(toPlain(assets), env);
  if (settings.error !== null || settings.engine === "python") return { skip: true };
  return { skip: false, assets };
}

const emit = (fn: ((t: string) => void) | undefined, fd: 1 | 2, s: string): void => {
  if (fn !== undefined) fn(s);
  else if (s !== "") fs.writeSync(fd, s);
};

function withAssetsFlag(stdout: string, assetsArg: string | undefined): string {
  if (assetsArg === undefined) return stdout;
  const opt = ` --assets ${shellQuote(assetsArg)}`;
  const marker = "scripts/orch discover ";
  return stdout
    .split("\n")
    .map((line) => {
      if (!line.startsWith("action: ")) return line;
      const at = line.indexOf(marker);
      if (at < 0) return line;
      const end = line.indexOf(")", at);
      if (end >= 0) return `${line.slice(0, end)}${opt}${line.slice(end)}`;
      const rep = line.indexOf("--replace", at);
      if (rep < 0) return line;
      const after = rep + "--replace".length;
      return `${line.slice(0, after)}${opt}${line.slice(after)}`;
    })
    .join("\n");
}

function applyAdmitted(
  argv: readonly string[],
  command: string,
  globalHarness: string | undefined,
  assetsArg: string | undefined,
  admitted: ReturnType<typeof admitDiscovery>,
  opts: BridgeOptions & { env: DiscoveryEnv; cwd: string },
): BridgeArgvResult {
  const parseEnv = { cwd: opts.cwd, home: opts.env.HOME };
  if (admitted.kind === "held") {
    if (!isGuardedCommandValid(command, argv, parseEnv, false))
      return { status: "run", argv: [...argv] };
    emit(opts.stdout, 1, withAssetsFlag(admitted.stdout, assetsArg));
    emit(opts.stderr, 2, admitted.stderr);
    return { status: "exit", code: admitted.exitCode };
  }
  if (admitted.kind !== "admitted") return { status: "run", argv: [...argv] };
  const injects = admitted.event === "admit_cache" && admitted.cachePath !== undefined;
  if (
    (injects || admitted.offlineNote !== undefined) &&
    !isGuardedCommandValid(command, argv, parseEnv, true)
  )
    return { status: "run", argv: [...argv] };
  if (admitted.offlineNote !== undefined) emit(opts.stderr, 2, admitted.offlineNote);
  if (!injects) return { status: "run", argv: [...argv] };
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

function runBridge(
  argv: readonly string[],
  opts: BridgeOptions & { env: DiscoveryEnv; cwd: string },
): BridgeArgvResult {
  const { command, subArgv, globalHarness } = splitLeadingHarness(argv);
  const read = opts.read ?? readAssetsBytes;
  const gate = bridgeGate(argv, command, opts.env, opts.cwd, read);
  if (gate.skip || command === undefined) return { status: "run", argv: [...argv] };
  const flag = scanAssetsFlag(subArgv);
  const assetsArg = flag.present ? flag.path : undefined;
  const assets = !flag.present
    ? gate.assets
    : assetsArg === undefined
      ? undefined
      : tryLoadAssetsMap(opts.env, opts.cwd, assetsArg, read);
  if (assets === undefined) return { status: "run", argv: [...argv] };
  const admitted = admitDiscovery({
    command,
    argv: subArgv,
    env: opts.env,
    cwd: opts.cwd,
    globalHarness,
    assets,
    read,
  });
  return applyAdmitted(argv, command, globalHarness, assetsArg, admitted, opts);
}

export function applyDiscoveryBridge(
  argv: readonly string[],
  opts: BridgeOptions & { env: DiscoveryEnv; cwd: string },
): BridgeArgvResult {
  const res = runBridge(argv, opts);
  lastWire = { argv, env: opts.env, cwd: opts.cwd, res };
  return res;
}

export function prepareBridgeArgv(
  argv: readonly string[],
  opts: BridgeOptions = {},
): BridgeArgvResult {
  const env = opts.env ?? process.env;
  const cwd = opts.cwd ?? process.cwd();
  const cached = lastWire?.argv === argv && lastWire.env === env && lastWire.cwd === cwd;
  const res = cached
    ? (lastWire as NonNullable<typeof lastWire>).res
    : runBridge(argv, { ...opts, env, cwd });
  lastWire = undefined;
  return res.status === "run" && res.pythonPrefix !== undefined
    ? { status: "run", argv: [...res.pythonPrefix, ...res.argv] }
    : res;
}
