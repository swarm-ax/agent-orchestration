// The real-git base differential's fixture, operations and Python oracle: a bare forge remote
// served over a fake ssh, checkout templates that lack some range commits or have no usable
// remote, and Python's `is_base_invariant`, `ensure_commits_local` and `policy_blob_oid_local` run
// per operation on its own copy of a template, with every git call recorded.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { generator } from "./gh-harness.process.test.ts";
import type { Gen } from "./gh-harness.process.test.ts";

const SCRIPTS = join(import.meta.dirname, "../../../../../skills/agent-orchestration/scripts");

/** The commits the remote has, by name; `Hb` is reachable only through `refs/pull/12/head`. */
export const NAMES = [
  "B0",
  "B1",
  "B2",
  "B3",
  "B4",
  "B5",
  "B6",
  "F",
  "Ha",
  "N2",
  "C",
  "Hm",
  "Hb",
  "Hb2",
] as const;
export type Name = (typeof NAMES)[number];
/** A commit no repository has. */
export const UNKNOWN = "5e".repeat(20);

export type Fixture = {
  readonly root: string;
  readonly env: Record<string, string>;
  readonly shas: Record<Name, string>;
  /** The policy digests of B0 (and every commit that keeps its policy), B2 and B6. */
  readonly digests: { readonly same: string; readonly changed: string; readonly none: string };
  /** Template checkouts by `<commits>-<remotes>`. */
  readonly templates: Record<string, string>;
};

const DATE = "2026-01-01T00:00:00Z";

/** Runs git in `dir`; its trimmed stdout. */
function gitIn(env: Record<string, string>, dir: string, ...args: string[]): string {
  const run = spawnSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...args], {
    env: { ...env, GIT_AUTHOR_DATE: DATE, GIT_COMMITTER_DATE: DATE },
    encoding: "utf8",
  });
  if (run.status !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr}`);
  return run.stdout.trim();
}

/** The work repository's history: each step starts a branch from a commit and commits on it. */
function history(git: (...args: string[]) => string, work: string): Record<Name, string> {
  const put = (name: string, text: string) => {
    mkdirSync(join(work, name, ".."), { recursive: true });
    writeFileSync(join(work, name), text);
  };
  const commit = (name: string) => {
    git("add", "-A");
    git("commit", "-q", "--no-gpg-sign", "--allow-empty", "-m", name);
    return git("rev-parse", "HEAD");
  };
  const from = (sha: string) => git("checkout", "-q", "--detach", sha);
  put(".agents/orchestration.md", "policy\n");
  put("AGENTS.md", "agents\n");
  put("a.txt", "0\n");
  const s: Partial<Record<Name, string>> = {};
  s.B0 = commit("B0");
  put("a.txt", "1\n");
  s.B1 = commit("B1");
  put("AGENTS.md", "agents 2\n");
  s.B2 = commit("B2");
  from(s.B0);
  chmodSync(join(work, ".agents/orchestration.md"), 0o755);
  s.B3 = commit("B3");
  from(s.B0);
  rmSync(join(work, "AGENTS.md"));
  symlinkSync("a.txt", join(work, "AGENTS.md"));
  s.B4 = commit("B4");
  from(s.B0);
  rmSync(join(work, ".agents"), { recursive: true });
  put(".agents", "a file\n");
  s.B5 = commit("B5");
  from(s.B0);
  rmSync(join(work, ".agents"), { recursive: true });
  rmSync(join(work, "AGENTS.md"));
  s.B6 = commit("B6");
  from(s.B0);
  put("a.txt", "f\n");
  s.F = commit("F");
  from(s.B0);
  put("b.txt", "a\n");
  s.Ha = commit("Ha");
  from(s.B1);
  put("a.txt", "2\n");
  s.N2 = commit("N2");
  from(s.B1);
  git("merge", "-q", "--no-ff", "--no-edit", s.Ha);
  s.C = git("rev-parse", "HEAD");
  from(s.B1);
  put("m.txt", "m\n");
  s.Hm = commit("Hm");
  from(s.B0);
  put("h.txt", "b\n");
  s.Hb = commit("Hb");
  put("h.txt", "b2\n");
  s.Hb2 = commit("Hb2");
  return s as Record<Name, string>;
}

/** `policy_blob_digest` of a commit's two policy blobs, read with `rev-parse`. */
function digest(env: Record<string, string>, work: string, sha: string): string {
  const blob = (path: string) => {
    const run = spawnSync(
      "git",
      ["-C", work, "rev-parse", "--verify", "--quiet", `${sha}:${path}`],
      {
        env,
        encoding: "utf8",
      },
    );
    return run.status === 0 ? run.stdout.trim() : "";
  };
  return createHash("sha256")
    .update(`${blob(".agents/orchestration.md")}\0${blob("AGENTS.md")}`, "ascii")
    .digest("hex");
}

const HAVE: Record<string, readonly Name[]> = {
  most: ["B0", "B1", "B2", "B3", "B4", "B5", "B6", "F", "Ha", "N2", "C", "Hm"],
  some: ["B1"],
  few: ["B0"],
};
const FORGE = "git@github.com:o/r.git";
const REMOTES: Record<string, readonly (readonly [string, string])[]> = {
  origin: [["origin", FORGE]],
  pair: [
    ["aaa", "git@example.test:o/r.git"],
    ["origin", FORGE],
  ],
  none: [],
  dead: [["origin", FORGE]],
};

/** The remote, its fake ssh and every template checkout under `root`. */
export function fixture(root: string): Fixture {
  const real = realpathSync(root);
  const env = {
    PATH: process.env["PATH"] ?? "/usr/bin:/bin",
    HOME: real,
    LANG: "C",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    AO_NO_DAEMON: "1",
  };
  const work = join(real, "work");
  const origin = join(real, "origin.git");
  mkdirSync(work);
  gitIn(env, real, "init", "-q", "-b", "main", work);
  gitIn(env, real, "init", "-q", "--bare", origin);
  const git = (...args: string[]) => gitIn(env, work, ...args);
  const shas = history(git, work);
  const pushes = HAVE["most"]?.map((name) => `${shas[name]}:refs/heads/t-${name}`) ?? [];
  git("push", "-q", origin, ...pushes, `${shas.Hb2}:refs/pull/12/head`);
  // Protocol v0 serves only advertised tips, so `Hb` itself cannot be fetched by its SHA.
  for (const [name, target] of [
    ["ssh-ok", origin],
    ["ssh-dead", join(real, "missing.git")],
  ] as const) {
    const file = join(real, name);
    writeFileSync(file, `#!/bin/sh\nunset GIT_PROTOCOL\nexec git upload-pack '${target}'\n`);
    chmodSync(file, 0o755);
  }
  const templates: Record<string, string> = {};
  for (const [have, names] of Object.entries(HAVE))
    for (const [kind, remotes] of Object.entries(REMOTES)) {
      const dir = join(real, "templates", `${have}-${kind}`);
      mkdirSync(dir, { recursive: true });
      gitIn(env, real, "init", "-q", "-b", "main", dir);
      const refs = names.map((name) => `refs/heads/t-${name}:refs/heads/t-${name}`);
      gitIn(env, dir, "fetch", "-q", "--no-tags", origin, ...refs);
      const ssh = join(real, kind === "dead" ? "ssh-dead" : "ssh-ok");
      // Git runs the command through the shell, so a TMPDIR with a space needs the quotes.
      gitIn(env, dir, "config", "core.sshCommand", `'${ssh}'`);
      gitIn(env, dir, "config", "ssh.variant", "simple");
      for (const [name, url] of remotes) gitIn(env, dir, "remote", "add", name, url);
      templates[`${have}-${kind}`] = dir;
    }
  const digests = {
    same: digest(env, work, shas.B0),
    changed: digest(env, work, shas.B2),
    none: digest(env, work, shas.B6),
  };
  return { root: real, env, shas, digests, templates };
}

export type GitOp = {
  readonly template: string;
  readonly kind: "invariant" | "ensure" | "blob";
  readonly cache: boolean;
  /** Seconds from the operation's start, or null. */
  readonly gitDeadline: number | null;
  readonly deadline: number | null;
  readonly timeout: number | null;
  readonly target: string | null;
  readonly adapter: string | null;
  readonly check?: Readonly<Record<string, unknown>>;
  readonly require?: boolean;
  readonly shas?: readonly unknown[];
  readonly prHead?: string | null;
  readonly commit?: unknown;
  /** Variables added to the fixture's environment: Python's `os.environ`, and the port's `env`. */
  readonly env?: Readonly<Record<string, string>>;
};

/** An object directory of the operation's own ("@/" is its checkout), with the checkout's objects
 * as an alternate: Python's fetch writes what it brings there, not into `.git/objects`. */
export const OWN_OBJECTS = {
  GIT_OBJECT_DIRECTORY: "@/objects-x",
  GIT_ALTERNATE_OBJECT_DIRECTORIES: "@/.git/objects",
};

/** The environments an operation adds, as Python's git inherits `os.environ`: an alternate object
 * store that holds every commit of the remote, an object directory of its own, or a GIT_* variable
 * these commands ignore. */
function extraEnv(gen: Gen, fix: Fixture): Record<string, string> | undefined {
  return odds<Record<string, string> | undefined>(gen, [
    [0.65, undefined],
    [0.12, { GIT_ALTERNATE_OBJECT_DIRECTORIES: join(fix.root, "origin.git", "objects") }],
    [0.1, OWN_OBJECTS],
    [0.13, { GIT_MERGE_VERBOSITY: "5" }],
  ]);
}

/** `op.env` for the checkout at `repo`: "@/" names it, and the own object directory exists. */
export function placedEnv(op: GitOp, repo: string): Record<string, string> | undefined {
  if (op.env === undefined) return undefined;
  const env = Object.fromEntries(
    Object.entries(op.env).map(([name, value]) => [
      name,
      value.startsWith("@/") ? join(repo, value.slice(2)) : value,
    ]),
  );
  const own = env["GIT_OBJECT_DIRECTORY"];
  if (own !== undefined)
    for (const sub of ["pack", "info"]) mkdirSync(join(own, sub), { recursive: true });
  return env;
}

/** [old tip, new tip, head, reviewed base] for each F10 outcome a real repository reaches. */
const SCENARIOS: readonly (readonly [Name, Name | "X", Name, Name])[] = [
  ["B1", "B1", "Ha", "B0"],
  ["B1", "N2", "Ha", "B0"],
  ["B0", "B3", "Ha", "B0"],
  ["B1", "B2", "Ha", "B0"],
  ["B0", "B4", "Ha", "B0"],
  ["B0", "B5", "Ha", "B0"],
  ["B0", "B6", "Ha", "B0"],
  ["B1", "F", "Ha", "B0"],
  ["B1", "C", "Ha", "B0"],
  ["B0", "N2", "Hm", "B0"],
  ["B1", "N2", "Hb", "B0"],
  ["B1", "N2", "Hb", "B0"],
  ["B1", "X", "Ha", "B0"],
  ["B1", "N2", "Ha", "B1"],
];

function odds<T>(gen: Gen, choices: readonly (readonly [number, T])[]): T {
  let roll = gen.next();
  for (const [weight, value] of choices) {
    if (roll < weight) return value;
    roll -= weight;
  }
  return (choices.at(-1) as readonly [number, T])[1];
}

function check(gen: Gen, fix: Fixture): Record<string, unknown> {
  const sha = (name: Name | "X") => (name === "X" ? UNKNOWN : fix.shas[name]);
  const upper = (value: string) => (gen.next() < 0.15 ? value.toUpperCase() : value);
  const [oldTip, newTip, head, reviewed] = gen.pick(SCENARIOS).map((name) => upper(sha(name)));
  const { same, changed } = fix.digests;
  const expected = odds<unknown>(gen, [
    [0.5, null],
    [0.36, same],
    [0.1, changed],
    [0.02, "bad"],
    [0.02, ""],
  ]);
  const live = odds<unknown>(gen, [
    [0.6, null],
    [0.25, same],
    [0.15, changed],
  ]);
  return { oldTip, newTip, head, reviewedBase: reviewed, expected, live };
}

function gitOp(gen: Gen, fix: Fixture): GitOp {
  const have = odds(gen, [
    [0.4, "most"],
    [0.3, "some"],
    [0.3, "few"],
  ]);
  const remotes = odds(gen, [
    [0.55, "origin"],
    [0.2, "pair"],
    [0.1, "none"],
    [0.15, "dead"],
  ]);
  const roll = gen.next();
  const env = extraEnv(gen, fix);
  const common = {
    ...(env === undefined ? {} : { env }),
    template: `${have}-${remotes}`,
    cache: gen.next() < 0.4,
    gitDeadline: odds(gen, [
      [0.7, null],
      [0.2, 600],
      [0.1, -1],
    ]),
    deadline: odds(gen, [
      [0.65, null],
      [0.25, 600],
      [0.1, -1],
    ]),
    timeout: odds(gen, [
      [0.6, null],
      [0.25, 30],
      [0.15, 600],
    ]),
    target: odds(gen, [
      [0.7, "github.com/o/r#12"],
      [0.1, "github.com/o/r#x1"],
      [0.12, "example.test/o/r#12"],
      [0.08, null],
    ]),
    adapter: gen.pick(["github", "github", "/opt/adapter", null]),
  };
  const { shas } = fix;
  if (roll < 0.6)
    return { kind: "invariant", ...common, check: check(gen, fix), require: gen.next() < 0.1 };
  if (roll < 0.8) {
    const pool = [...Object.values(shas), UNKNOWN, shas.Hb.toUpperCase(), "zz", 7, null];
    const listed = Array.from({ length: Math.floor(gen.next() * 7) }, () => gen.pick(pool));
    const prHead = gen.pick([shas.Hb, shas.Hb.toUpperCase(), shas.Ha, null]);
    return { kind: "ensure", ...common, shas: listed, prHead };
  }
  const pool = [shas.B0, shas.B2, shas.B3, shas.B4, shas.B5, shas.B6, shas.Hb, UNKNOWN];
  return { kind: "blob", ...common, commit: gen.pick<unknown>([...pool, "zz", 7, null]) };
}

/** `count` operations from `seed`. */
export function gitOperations(fix: Fixture, seed: number, count: number): GitOp[] {
  const gen = generator(seed);
  return Array.from({ length: count }, () => gitOp(gen, fix));
}

const ORACLE = String.raw`
import json, os, subprocess, sys, time
sys.path.insert(0, sys.argv[1])
import orch
core = orch._review_outcome.args[0]
base = orch._sibling_module("orch_landing_base")
with open(sys.argv[2]) as handle:
    env, ops = json.load(handle)
REAL_RUN = subprocess.run
CALLS, REPO = [], [None]

# check_output runs through subprocess.run, so each git call is recorded once.
def run(argv, *a, **kw):
    args, where = list(argv[1:]), kw.get("cwd")
    if args[:1] == ["-C"]:
        where, args = args[1], args[2:]
    lazy = (kw.get("env") or {}).get("GIT_NO_LAZY_FETCH")
    CALLS.append(["repo" if where == REPO[0] else where, *args, lazy])
    return REAL_RUN(argv, *a, **kw)

subprocess.run = run

def call(op, repo, at):
    item = core.ForgeItem.parse(op["target"]) if op["target"] else None
    if op["kind"] == "invariant":
        c = op["check"]
        ok, reason = base.is_base_invariant(
            core, repo, old_tip=c["oldTip"], new_tip=c["newTip"], head=c["head"],
            reviewed_base=c["reviewedBase"], expected_policy_blob=c["expected"],
            live_policy_blob=c["live"], item=item, adapter=op["adapter"],
            require_expected_policy_blob=op["require"], timeout=op["timeout"], deadline=at(op["deadline"]))
        return [ok, reason]
    if op["kind"] == "ensure":
        return sorted(base.ensure_commits_local(
            core, repo, item, op["shas"], pr_head=op["prHead"], adapter=op["adapter"],
            timeout=op["timeout"], deadline=at(op["deadline"])))
    return base.policy_blob_oid_local(core, repo, op["commit"], deadline=at(op["deadline"]))

out = open(sys.argv[3], "w")
for op in ops:
    os.environ.clear()
    os.environ.update({**env, **op.get("env", {})})
    REPO[0] = op["repo"]
    CALLS.clear()
    now = time.monotonic()
    at = lambda offset: None if offset is None else now + offset
    tokens = (core._git_cache.set({} if op["cache"] else None), core._git_deadline.set(at(op["gitDeadline"])))
    try:
        result = ["ok", call(op, op["repo"], at)]
    except Exception as exc:
        result = ["raise", type(exc).__name__, str(exc)]
    finally:
        core._git_deadline.reset(tokens[1])
        core._git_cache.reset(tokens[0])
    out.write(json.dumps([result, CALLS]) + "\n")
    out.flush()
`;

/** Starts Python over `ops`, each on the checkout at its `repo`; resolves once it exits. */
export function oracle(
  fix: Fixture,
  ops: readonly (GitOp & { repo: string })[],
): { output: string; done: Promise<string> } {
  const input = join(fix.root, "py-ops.json");
  const output = join(fix.root, "py-out.jsonl");
  writeFileSync(input, JSON.stringify([fix.env, ops]));
  const env = { PATH: fix.env.PATH, AO_NO_DAEMON: "1", PYTHONIOENCODING: "utf-8" };
  const child = spawn("python3", ["-I", "-c", ORACLE, SCRIPTS, input, output], {
    env,
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  const done = new Promise<string>((resolve) =>
    child.on("exit", (code) => resolve(`${code}: ${stderr}`)),
  );
  return { output, done };
}

/** Which of the named commits (and the unknown one) a checkout has. */
export function present(fix: Fixture, repo: string): string[] {
  const names = [...NAMES, "X"] as const;
  const shas = names.map((name) => (name === "X" ? UNKNOWN : fix.shas[name]));
  const run = spawnSync("git", ["-C", repo, "cat-file", "--batch-check=%(objecttype)"], {
    env: fix.env,
    encoding: "utf8",
    input: shas.map((sha) => `${sha}\n`).join(""),
  });
  const rows = run.stdout.split("\n");
  return names.filter((_, index) => rows[index] === "commit");
}
