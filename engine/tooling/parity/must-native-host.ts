import { execFileSync, spawnSync, type SpawnSyncReturns } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import {
  buildHost,
  comparable,
  fixtureHostId,
  observe,
  tree,
  type Run,
} from "../../src/slice-router/host-shape/tree.ts";
import { scratchRoot } from "../scratch-root.ts";

export type Engine = { file: string; lead: string[] };
export type Wrap = (engine: Engine, root: string) => Engine;

export const unwrapped: Wrap = (engine) => engine;

const source = fileURLToPath(new URL("../../../", import.meta.url));
const skill = join(source, "skills/agent-orchestration");

export function hideSource(engine: Engine, root: string): Engine {
  return {
    file: "bwrap",
    lead: [
      "--unshare-net",
      "--unshare-pid",
      "--die-with-parent",
      "--ro-bind",
      "/",
      "/",
      "--dev",
      "/dev",
      "--proc",
      "/proc",
      // The user namespace can map host root to nobody. Give the installed
      // cache a trusted ancestor before binding its fixture back under /tmp.
      ...(root.startsWith("/tmp/") ? ["--tmpfs", "/tmp"] : []),
      "--bind",
      root,
      root,
      "--tmpfs",
      realpathSync(source),
      "--",
      engine.file,
      ...engine.lead,
    ],
  };
}

export function stageBinary(binary: string, root: string): Engine {
  const staged = join(root, "orch");
  copyFileSync(binary, staged);
  chmodSync(staged, 0o700);
  return { file: staged, lead: [] };
}

export function pythonAt(path: string): Engine {
  const dirs = (process.env.PATH ?? "").split(":");
  const file = dirs.map((dir) => resolve(dir, "python3")).find((at) => existsSync(at));
  if (file === undefined)
    throw new Error("must-native needs python3 for installed entry-point parity");
  return { file, lead: ["-B", path] };
}

export const pythonOracle = (): Engine => pythonAt(join(skill, "scripts/orch.py"));

export function readReleased(root: string): string[] {
  const script = readFileSync(join(root, "skill/scripts/orch-launcher.sh"), "utf8");
  const words = /^RELEASED='([^'\n]*)'$/mu.exec(script)?.[1];
  if (words === undefined) throw new Error("inspect the RELEASED list in orch-launcher.sh");
  return [...new Set(words.trim().split(/\s+/u).filter(Boolean))];
}

/** A scratch folder with a `gh` that always fails and a skill copy whose Python implementation exits 97. */
export function setUp(wrap: Wrap = unwrapped): {
  root: string;
  env: Record<string, string> & { PATH: string };
} {
  const parent = process.platform === "linux" && wrap === hideSource ? "/tmp" : scratchRoot();
  const root = mkdtempSync(join(realpathSync(parent), "must-native-"));
  const home = join(root, "box/home");
  mkdirSync(join(root, "bin"));
  writeFileSync(join(root, "bin/gh"), "#!/bin/sh\nexit 1\n");
  chmodSync(join(root, "bin/gh"), 0o755);
  // Children that fall to Python reach the stub. The direct smoke uses the real interpreter.
  writeFileSync(join(root, "bin/python3"), "#!/bin/sh\nexit 97\n");
  chmodSync(join(root, "bin/python3"), 0o755);
  cpSync(skill, join(root, "skill"), { recursive: true });
  writeFileSync(join(root, "skill/scripts/orch_core.py"), "raise SystemExit(97)\n");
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
): { launcher: Engine; native: Engine } {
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
  return {
    launcher: { file: "sh", lead: [join(scripts, "orch")] },
    native: { file: installed, lead: [] },
  };
}

export function releasedEnv(
  env: Record<string, string>,
  root: string,
  command: string | undefined,
  node: boolean,
): Record<string, string> {
  const base = { ...env };
  delete base.AO_ENGINE;
  if (!node) delete base.AO_PYTHON_CLI;
  // Compare check outside a harness so the discovery setup advisory is out of scope.
  if (command === "check") {
    delete base.T3CODE_THREAD_ID;
    delete base.CLAUDECODE;
    delete base.CLAUDE_CODE_SESSION_ID;
  }
  return {
    ...base,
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
  pristine?: Run,
): { run: Run; done: Done } {
  let last: Done | undefined;
  const run = observe(
    box,
    join(box, "orchard"),
    path,
    args,
    () => {
      last = act();
      const streams: { stdout: string | null; stderr: string | null } = last;
      return { code: last.status, stdout: streams.stdout ?? "", stderr: streams.stderr ?? "" };
    },
    pristine,
  );
  if (last === undefined) throw new Error("observe did not run the engine");
  return { run, done: last };
}

/** Make the Git fixture once. Restore it to the same path with its relative links for each run. */
export function prepareHost(root: string, path: string): Host {
  const box = join(root, "box");
  const seed = join(root, "seed");
  const now = `${new Date(Date.now() - 60_000).toISOString().slice(0, 19)}+00:00`;
  const shas = buildHost(box, now, path);
  // The ledger summary cache skips recently changed archives. Copying the fixture resets ctime,
  // so a slow run can cross the two-second cutoff on only one side. Keep this archive fresh by mtime.
  const archive = join(
    box,
    "home/.config/agent-orchestration/ledger.jsonl.archive-0000000000000001",
  );
  const archiveMtime = Date.parse(now) / 1000 + 86_400;
  utimesSync(archive, archiveMtime, archiveMtime);
  const pristine = observe(box, join(box, "orchard"), path, [], () => ({
    code: 0,
    stdout: "",
    stderr: "",
  }));
  renameSync(box, seed);
  return (
    engine: Engine,
    args: string[],
    env: Record<string, string>,
    options: { fallback?: boolean; fresh?: boolean } = {},
  ) => {
    rmSync(box, { recursive: true, force: true });
    // Restore the plan and archive mtimes along with the fixture bytes.
    cpSync(seed, box, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
    if (options.fresh === true) rmSync(join(box, fixtureHostId));
    const argv = args.map((arg) =>
      arg.replaceAll("{base}", shas.base).replaceAll("{head}", shas.head).replaceAll("{box}", box),
    );
    const cwd = join(box, "orchard");
    const result = seen(box, path, argv, () => launch(engine, argv, cwd, env), pristine);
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

function firstDiff(binary: string, reference: string, label: string): string | undefined {
  if (binary === reference) return undefined;
  const [a, b] = [binary.split("\n"), reference.split("\n")];
  let at = 0;
  while (a[at] === b[at]) at++;
  return `line ${at + 1}: binary ${JSON.stringify(a[at] ?? "")} vs ${label} ${JSON.stringify(b[at] ?? "")}`;
}

/** The first difference in exit code, stdout, stderr or written files; undefined when they match. */
export function differs(native: Run, reference: Run, python = false): string | undefined {
  const [a, b] = [comparable(native, python), comparable(reference, python)];
  const label = python ? "Python" : "node";
  if (a.outcome.code !== b.outcome.code)
    return `exit ${a.outcome.code} (binary) vs ${b.outcome.code} (${label})${!python && b.outcome.code === 97 ? ": Node fell to Python, so there is no reference answer" : ""}`;
  for (const stream of ["stdout", "stderr"] as const) {
    const found = firstDiff(a.outcome[stream], b.outcome[stream], label);
    if (found !== undefined) return `${stream} ${found}`;
  }
  const names = Object.keys({ ...a.files, ...b.files });
  const file = names.find((name) => a.files[name] !== b.files[name]);
  return file === undefined ? undefined : `written file ${file} differs`;
}
