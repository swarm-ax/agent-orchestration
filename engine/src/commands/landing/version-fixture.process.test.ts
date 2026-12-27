// The Python oracle and the Git repositories shared by the cap-state and version-observation tests.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { TestContext } from "node:test";

import { Defer } from "../review/report-text.ts";

const SCRIPTS = resolve(import.meta.dirname, "../../../../skills/agent-orchestration/scripts");
export type Env = Record<string, string>;

/** Runs `body` with `core`, `load(name)`, `dump(value)` and the decoded `data`; it sets `out`. */
export function oracle(body: string, data: unknown, env: Env): unknown {
  const program = `
import dataclasses, enum, json, sys
sys.path.insert(0, sys.argv[1])
import orch_core as core
load = core._sibling_module
def dump(value):
    if dataclasses.is_dataclass(value):
        return {f.name: dump(getattr(value, f.name)) for f in dataclasses.fields(value)}
    if isinstance(value, enum.Enum):
        return value.name
    return [dump(item) for item in value] if isinstance(value, (list, tuple)) else value
def attempt(work):
    try:
        return dump(work())
    except Exception as exc:
        return {"raises": type(exc).__name__}
data = json.load(sys.stdin)
${body}
json.dump(out, sys.stdout)
`;
  const text = execFileSync("python3", ["-c", program, SCRIPTS], {
    env,
    input: JSON.stringify(data),
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
  return JSON.parse(text);
}

const snake = (key: string) =>
  key
    .split("")
    .map((c) => (c === c.toLowerCase() ? c : "_" + c.toLowerCase()))
    .join("");
/** A TypeScript value under Python's field names, without the union tags. */
export function plain(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(plain);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => key !== "tag")
      .map(([key, item]) => [snake(key), plain(item)]),
  );
}

export function attempt(work: () => unknown): unknown {
  try {
    return plain(work());
  } catch (error) {
    if (error instanceof Defer) return { defer: error.message };
    throw error;
  }
}

export function scratch(t: TestContext): { dir: string; env: Env } {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "ao-l4b-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: dir,
    TMPDIR: dir,
    LC_ALL: "C.UTF-8",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
  };
  return { dir, env };
}

type Files = Record<string, string>;
export type Repo = {
  readonly dir: string;
  readonly root: string;
  readonly env: Env;
  readonly run: (args: string[], input?: string | Buffer) => string;
  readonly blob: (text: string) => string;
  readonly commit: (files: Files, ...parents: string[]) => string;
  readonly shim: (name: string, body: string) => Env;
};
/** A repository whose commits are written straight from a file map, so any graph is one call. */
export function repository(t: TestContext): Repo {
  const { dir, env } = scratch(t);
  const root = join(dir, "repo");
  const run = (args: string[], input: string | Buffer = "") =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.org", ...args], {
      cwd: root,
      env,
      input,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
    }).trim();
  mkdirSync(root);
  run(["init", "-q", "-b", "main"]);
  let serial = 0;
  const blob = (text: string) => run(["hash-object", "-w", "--stdin"], text);
  const tree = (files: Files) =>
    run(
      ["mktree", "-z"],
      Buffer.concat(
        Object.entries(files).map(([name, text]) =>
          Buffer.from(`100644 blob ${blob(text)}\t${name}\0`, "latin1"),
        ),
      ),
    );
  const commit = (files: Files, ...parents: string[]) =>
    run([
      "commit-tree",
      tree(files),
      ...parents.flatMap((p) => ["-p", p]),
      "-m",
      `c${String(serial++)}`,
    ]);
  /** An environment whose `git` runs `body` (sh) before the real one. */
  const shim = (name: string, body: string): Env => {
    const bin = join(dir, name);
    mkdirSync(bin);
    const real = execFileSync("sh", ["-c", "command -v git"], { env, encoding: "utf8" }).trim();
    writeFileSync(join(bin, "git"), `#!/bin/sh\n${body}\nexec "${real}" "$@"\n`);
    chmodSync(join(bin, "git"), 0o700);
    return { ...env, PATH: `${bin}:${env.PATH}` };
  };
  return { dir, root, env, run, blob, commit, shim };
}

/** A repeatable generator of numbers in [0, 1). */
export function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

export function pick<T>(next: () => number, values: readonly T[]): T {
  const value = values[Math.floor(next() * values.length)];
  assert.ok(value !== undefined);
  return value;
}
