// #617 twin replay T2: the bwrap box one side of a call runs in. The root is read-only, the side's
// copy is mounted over the real config and state folders, its own TMPDIR is the only other writable
// folder, and /tmp and the user's runtime folder (the daemon's and other sockets) are empty tmpfs
// mounts but for the paths strictly under /tmp the call names (in its words or after `=`) and
// leads to, read-only. An option with NUL never reaches bwrap. bwrap reads its options, with the
// call's environment, from its stdin and runs with an empty environment, so no value of it is on
// bwrap's command line or loaded into bwrap itself. The box has no network and its own PID
// namespace, so all it started dies with it. bwrap reports the command's exit on fd 3 only when it
// started the command, so a box that failed to mount says so.
import { spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import process from "node:process";

/** One engine's copy: `root` holds `config` and `state`; `tmp` is its TMPDIR. */
export interface Copy {
  readonly root: string;
  readonly tmp: string;
}

/** The real folders a copy is mounted over (and optional read-only paths under /tmp). */
export interface Real {
  readonly config: string;
  readonly state: string;
  readonly work?: string;
  readonly ro?: readonly string[];
}

/** Each real folder a box binds a copy's folder over, with that folder, in the order bwrap mounts
 *  them. */
export type Binds = readonly (readonly [string, string])[];

export const bound = (copy: Copy, real: Real): Binds => [
  [real.config, join(copy.root, "config")],
  [real.state, join(copy.root, "state")],
  ...(real.work !== undefined && existsSync(join(copy.root, "work"))
    ? ([[real.work, join(copy.root, "work")]] as const)
    : []),
];

export interface Boxed {
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly command: readonly string[];
  /** The call's own words, when `command` wraps them. */
  readonly words?: readonly string[];
}

export interface Ran {
  /** Each byte as one Latin-1 character, as for `stderr`: two runs print alike only byte for byte. */
  readonly stdout: string;
  readonly stderr: string;
  /** The exit code, or -1 when a signal or the timeout ended the run. */
  readonly exit: number;
  /** Whether bwrap started the command and saw it end. */
  readonly started: boolean;
  /** Whether the run printed more than its box keeps, 256 MiB on all its pipes together, so it was
   *  cut there and what it printed past that is lost. */
  readonly overflowed: boolean;
}

export const REFUSAL =
  "the twin replay needs bwrap with user namespaces; action: run it where `bwrap --ro-bind / / true` works";

/** The bwrap options of `copy`'s box for `call`; its command goes after them, on bwrap's line. */
export function boxArgs(copy: Copy, real: Real, call: Boxed): string[] {
  const runtime = `/run/user/${process.getuid?.() ?? 0}`;
  const words = (call.words ?? []).flatMap((word) => [word, word.slice(word.indexOf("=") + 1)]);
  const named = [call.cwd, ...call.command, ...words, ...(real.ro ?? [])]
    .filter((at) => at.startsWith("/"))
    .map((at) => resolve(at))
    .filter((at) => (existsSync(at) ? realpathSync(at) : at).startsWith("/tmp/"));
  const shown = [...new Set(named)].flatMap((at) => ["--ro-bind-try", at, at]);
  const env = Object.entries({ ...call.env, TMPDIR: copy.tmp }).flatMap((v) => ["--setenv", ...v]);
  return [
    ["--ro-bind", "/", "/", "--dev", "/dev", "--ro-bind-try", "/dev/shm", "/dev/shm"],
    ["--proc", "/proc", "--tmpfs", "/tmp", ...shown],
    existsSync(runtime) ? ["--tmpfs", runtime] : [],
    bound(copy, real).flatMap(([at, from]) => ["--bind", from, at]),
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
  if (path === undefined || [...options, ...command].some((arg) => arg.includes("\0")))
    return { stdout: "", stderr: "", status: null, output: [] };
  return spawnSync(path, ["--args", "0", "--", ...command], {
    input: Buffer.from(
      [...options, "--json-status-fd", "3"].map((option) => `${option}\0`).join(""),
    ),
    env: {},
    stdio: ["pipe", "pipe", "pipe", "pipe"],
    encoding: "latin1",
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
  const started = /"exit-code"/u.test(String(done.output[3] ?? ""));
  // spawnSync cuts a run whose pipes hold more than `maxBuffer` bytes in all, and says so.
  const overflowed = (done as { error?: { code?: unknown } }).error?.code === "ENOBUFS";
  return { stdout: done.stdout, stderr: done.stderr, exit: done.status ?? -1, started, overflowed };
}
