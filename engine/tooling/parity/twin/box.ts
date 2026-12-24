// #617 twin replay T2: the bwrap box one side of a call runs in. The root is read-only, the side's
// copy is mounted over the real config and state folders, its own TMPDIR is the only other writable
// folder, and /tmp and the user's runtime folder (the daemon's and other sockets) are empty tmpfs
// mounts but for the paths under /tmp the call names, read-only. bwrap reads its options, with the
// call's environment, from its stdin and runs with an empty environment, so no value of it is on
// bwrap's command line or loaded into bwrap itself. The box has no network and its own PID
// namespace, so all it started dies with it.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";

/** One engine's copy: `root` holds `config` and `state`; `tmp` is its TMPDIR. */
export interface Copy {
  readonly root: string;
  readonly tmp: string;
}

/** The real folders a copy is mounted over. */
export interface Real {
  readonly config: string;
  readonly state: string;
}

export interface Boxed {
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly command: readonly string[];
}

export interface Ran {
  readonly stdout: string;
  readonly stderr: string;
  /** The exit code, or -1 when a signal or the timeout ended the run. */
  readonly exit: number;
}

export const REFUSAL =
  "the twin replay needs bwrap with user namespaces; action: run it where `bwrap --ro-bind / / true` works";

/** The bwrap options of `copy`'s box for `call`; its command goes after them, on bwrap's line. */
export function boxArgs(copy: Copy, real: Real, call: Boxed): string[] {
  const runtime = `/run/user/${process.getuid?.() ?? 0}`;
  const named = [...new Set([call.cwd, ...call.command])].filter((at) => at.startsWith("/tmp/"));
  const env = Object.entries({ ...call.env, TMPDIR: copy.tmp }).flatMap((pair) => [
    "--setenv",
    ...pair,
  ]);
  return [
    ["--ro-bind", "/", "/", "--dev", "/dev", "--ro-bind-try", "/dev/shm", "/dev/shm"],
    ["--proc", "/proc", "--tmpfs", "/tmp", ...named.flatMap((at) => ["--ro-bind-try", at, at])],
    existsSync(runtime) ? ["--tmpfs", runtime] : [],
    ["--bind", join(copy.root, "config"), real.config],
    ["--bind", join(copy.root, "state"), real.state],
    ["--bind", copy.tmp, copy.tmp, "--chdir", call.cwd, ...env],
    ["--unshare-net", "--unshare-pid", "--new-session", "--die-with-parent"],
  ].flat();
}

/** Runs `command` in bwrap, found on this process's PATH, until `timeoutMs`, giving it `options`
 *  on its stdin; bwrap takes the command only from its command line. */
function bwrap(options: readonly string[], command: readonly string[], timeoutMs: number) {
  const path = (process.env["PATH"] ?? "")
    .split(":")
    .map((dir) => join(dir, "bwrap"))
    .find((at) => existsSync(at));
  if (path === undefined) return { stdout: "", stderr: "", status: null };
  return spawnSync(path, ["--args", "0", "--", ...command], {
    input: options.map((option) => `${option}\0`).join(""),
    env: {},
    encoding: "utf8",
    timeout: timeoutMs,
    killSignal: "SIGKILL",
    maxBuffer: 256 * 1024 * 1024,
  });
}

/** Whether bwrap can make a box here at all. */
export const bwrapWorks = (): boolean =>
  bwrap(["--ro-bind", "/", "/", "--unshare-net"], ["true"], 10_000).status === 0;

/** Runs one side of a call in its box; the box dies with the run at `timeoutMs`. */
export function inBox(copy: Copy, real: Real, call: Boxed, timeoutMs: number): Ran {
  const done = bwrap(boxArgs(copy, real, call), call.command, timeoutMs);
  return { stdout: done.stdout, stderr: done.stderr, exit: done.status ?? -1 };
}
