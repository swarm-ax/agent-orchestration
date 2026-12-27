import { execFileSync, spawnSync, type SpawnSyncReturns } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import {
  buildHost,
  fixtureHostId,
  observe,
  tree,
  type Run,
} from "../../src/slice-router/host-shape/tree.ts";
import { scratchRoot } from "../scratch-root.ts";
export type Engine = { file: string; lead: string[] };

const skill = fileURLToPath(new URL("../../../skills/agent-orchestration/", import.meta.url));

/** A scratch folder with a `gh` that always fails and a skill copy whose orch.py exits 97. */
export function setUp(): { root: string; env: Record<string, string> & { PATH: string } } {
  const root = mkdtempSync(join(realpathSync(scratchRoot()), "must-native-"));
  const home = join(root, "box/home");
  mkdirSync(join(root, "bin"));
  writeFileSync(join(root, "bin/gh"), "#!/bin/sh\nexit 1\n");
  chmodSync(join(root, "bin/gh"), 0o755);
  // No Python at all: a fall to it exits 97 on the binary and on Node, never an answer to compare.
  writeFileSync(join(root, "bin/python3"), "#!/bin/sh\nexit 97\n");
  chmodSync(join(root, "bin/python3"), 0o755);
  cpSync(skill, join(root, "skill"), { recursive: true });
  writeFileSync(join(root, "skill/scripts/orch.py"), "import sys\nsys.exit(97)\n");
  const env = {
    PATH: `${join(root, "bin")}:${process.env.PATH ?? ""}`,
    HOME: home,
    XDG_STATE_HOME: join(home, ".local/state"),
    LANG: "C.UTF-8",
    CLAUDECODE: "1",
    GIT_EDITOR: "true",
    CLAUDE_CODE_SESSION_ID: "00000000-0000-4000-8000-000000000001",
    T3CODE_THREAD_ID: "t-1",
    AO_ENGINE: "ts",
    AO_PYTHON_CLI: join(root, "skill/scripts/orch.py"),
    // Node compiles each module once for its many runs; the binary ignores it. Outside the box.
    NODE_COMPILE_CACHE: join(root, "node-cache"),
  };
  return { root, env };
}

/** Install the candidate once under a synthetic pin, so snapshot sees no AO_BIN_PATH override. */
export function installCandidate(
  binary: string,
  root: string,
  env: Record<string, string>,
): Engine {
  const scripts = join(root, "skill/scripts");
  const cache = join(root, "installed");
  const arch = process.arch === "arm64" ? "arm64" : "x64";
  const os = process.platform === "darwin" ? "Darwin" : "Linux";
  const target = os === "Darwin" ? "darwin-arm64" : `linux-${arch}-musl`;
  const digest = createHash("sha256").update(readFileSync(binary)).digest("hex");
  const version = "1.0.0";
  const dir = join(cache, version, `${target}-${digest.slice(0, 12)}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const installed = join(dir, "orch");
  copyFileSync(binary, installed);
  chmodSync(installed, 0o700);
  const identity = execFileSync(
    "sh",
    ["-c", '. "$1"; os=$2; metadata "$3"', "sh", join(scripts, "orch-launcher.sh"), os, installed],
    { env, encoding: "utf8" },
  );
  writeFileSync(`${installed}.verified`, `${digest} ${identity}`, { mode: 0o600 });
  writeFileSync(join(scripts, "engine.txt"), `${version} ${target} ${digest}\n`);
  return { file: "sh", lead: [join(scripts, "orch")] };
}

export function releasedEnv(
  env: Record<string, string>,
  root: string,
  command: string | undefined,
  node: boolean,
): Record<string, string> {
  return {
    ...env,
    AO_ENGINE: "",
    AO_BIN_CACHE_DIR: join(root, "installed"),
    // Snapshot defers on steering variables. An absent state directory disables released
    // recording for it without changing what the launcher exports to the installed binary.
    ...(command === "snapshot"
      ? { XDG_STATE_HOME: join(env.HOME ?? "", "unused-state") }
      : { AO_ENGINE_RECORD: "0", AO_OFFLINE: "1" }),
    ...(node ? { _AO_RELEASED: "1" } : {}),
  };
}

/** One engine's run of `args` in `cwd`; a spawn error leaves both streams null. */
export function launch(
  engine: Engine,
  args: string[],
  cwd: string,
  env: Record<string, string>,
): Done {
  return spawnSync(engine.file, [...engine.lead, ...args], {
    cwd,
    env,
    input: "",
    encoding: "utf8",
    timeout: 30_000,
  });
}

export type Done = SpawnSyncReturns<string>;

/** What `act` printed and left in `box`, with the process result it came from. */
export function seen(
  box: string,
  path: string,
  args: string[],
  act: () => Done,
): { run: Run; done: Done } {
  let last: Done | undefined;
  const run = observe(box, join(box, "orchard"), path, args, () => {
    last = act();
    const streams: { stdout: string | null; stderr: string | null } = last;
    return { code: last.status, stdout: streams.stdout ?? "", stderr: streams.stderr ?? "" };
  });
  if (last === undefined) throw new Error("observe did not run the engine");
  return { run, done: last };
}

/** Make the Git fixture once. Restore it to the same path with its relative links for each run. */
export function prepareHost(root: string, path: string): Host {
  const box = join(root, "box");
  const seed = join(root, "seed");
  const now = `${new Date(Date.now() - 60_000).toISOString().slice(0, 19)}+00:00`;
  const shas = buildHost(box, now, path);
  renameSync(box, seed);
  return (
    engine: Engine,
    args: string[],
    env: Record<string, string>,
    options: { fallback?: boolean; fresh?: boolean } = {},
  ) => {
    rmSync(box, { recursive: true, force: true });
    cpSync(seed, box, { recursive: true, verbatimSymlinks: true });
    if (options.fresh === true) rmSync(join(box, fixtureHostId));
    const argv = args.map((arg) =>
      arg.replaceAll("{base}", shas.base).replaceAll("{head}", shas.head).replaceAll("{box}", box),
    );
    const cwd = join(box, "orchard");
    const result = seen(box, path, argv, () => launch(engine, argv, cwd, env));
    const changed =
      options.fallback === true &&
      JSON.stringify(tree(box)) !== JSON.stringify(result.run.ran.previous);
    return { ...result, changed };
  };
}

export type Host = (
  engine: Engine,
  args: string[],
  env: Record<string, string>,
  options?: { fallback?: boolean; fresh?: boolean },
) => ReturnType<typeof seen> & { changed: boolean };
