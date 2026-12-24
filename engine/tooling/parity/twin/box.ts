// #617 twin replay T2: the bwrap box one side of a call runs in. The root is read-only, the side's
// copy is mounted over the real config and state folders, its own TMPDIR is the only other writable
// folder, the environment is only the call's, and the box has no network and dies with the replay.
import { spawnSync } from "node:child_process";
import { join } from "node:path";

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

/** The bwrap arguments that run `call.command` in `copy`'s box. */
export function boxArgs(copy: Copy, real: Real, call: Boxed): string[] {
  const env = Object.entries(call.env).flatMap(([name, value]) => ["--setenv", name, value]);
  return [
    ["--ro-bind", "/", "/", "--dev", "/dev", "--ro-bind-try", "/dev/shm", "/dev/shm"],
    ["--proc", "/proc", "--tmpfs", "/tmp"],
    ["--bind", join(copy.root, "config"), real.config],
    ["--bind", join(copy.root, "state"), real.state],
    ["--bind", copy.tmp, copy.tmp, "--clearenv", ...env, "--setenv", "TMPDIR", copy.tmp],
    ["--chdir", call.cwd, "--unshare-net", "--new-session", "--die-with-parent"],
    ["--", ...call.command],
  ].flat();
}

/** Runs bwrap until `timeoutMs`. The name sits in a variable: knip reads a literal as a package binary. */
function bwrap(args: readonly string[], timeoutMs: number) {
  const program = "bwrap";
  return spawnSync(program, args, {
    encoding: "utf8",
    timeout: timeoutMs,
    killSignal: "SIGKILL",
    maxBuffer: 256 * 1024 * 1024,
  });
}

/** Whether bwrap can make a box here at all. */
export const bwrapWorks = (): boolean =>
  bwrap(["--ro-bind", "/", "/", "--unshare-net", "true"], 10_000).status === 0;

/** Runs one side of a call in its box; the box dies with the run at `timeoutMs`. */
export function inBox(copy: Copy, real: Real, call: Boxed, timeoutMs: number): Ran {
  const done = bwrap(boxArgs(copy, real, call), timeoutMs);
  return { stdout: done.stdout, stderr: done.stderr, exit: done.status ?? -1 };
}
