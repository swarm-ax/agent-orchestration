// The scripted git of the base invariance tests (F10.1-F10.17): one model answers TypeScript's
// `Exec` and, in the oracle, Python's `subprocess.run` and `check_output`, on a virtual clock that
// moves only when a call costs time or hangs until its timeout. Times stay on a quarter-second
// grid, so both sides compute the same timeouts to the millisecond. The oracle runs Python's real
// `is_base_invariant`, `ensure_commits_local` and `policy_blob_oid_local` with their real helpers
// (`_git`, `_run_git`, `_review_commit`, `_checkout_forge_remotes`, `resolve_review_base`), so the
// two sides must make the same git calls, with the same timeouts, and end with the same commits.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { GIT_TIMEOUT_MS } from "../../../core/entry.ts";
import type { Exec, ExecOutcome } from "../../../core/entry.ts";

/** A git answer: an exit (output as Latin-1 text for its bytes), a hang until the call's timeout,
 * or a spawn failure. A fetch's answer may bring commits. */
export type Answer =
  | {
      readonly rc: number;
      readonly out?: string;
      readonly err?: string;
      readonly cost?: number;
      readonly brings?: readonly string[];
    }
  | { readonly hang: true }
  | { readonly oserror: true };

export interface WorldSpec {
  /** The commits the checkout holds. */
  readonly local: readonly string[];
  /** What `rev-parse X^{commit}` prints for a local `X` that is not its own name (a tag). */
  readonly peel?: Readonly<Record<string, string>>;
  /** Answers by git's arguments after `--no-replace-objects`, joined with spaces. */
  readonly reads: Readonly<Record<string, Answer>>;
  /** Fetch answers by `REMOTE WHAT`. */
  readonly fetches: Readonly<Record<string, Answer>>;
}

/** One call as both sides record it: the directory, git's arguments, the timeout in ms (null for
 * none) and GIT_NO_LAZY_FETCH. */
export type Call = [string, ...unknown[]];

export const T0 = 1000;
const MISSING: Answer = { rc: 128, err: "fatal: Needed a single revision\n" };
const UNKNOWN: Answer = { rc: 128, err: "fatal: bad object\n" };
const bytes = (text: string | undefined): Uint8Array =>
  Uint8Array.from(text ?? "", (char) => char.charCodeAt(0));

/** The model's git and clock, the calls it saw and the commits it ends with. */
export interface World {
  readonly exec: Exec;
  readonly clock: () => number;
  /** Moves the clock as the oracle's `time.sleep` does. */
  readonly advance: (seconds: number) => void;
  readonly calls: Call[];
  readonly local: Set<string>;
}

/** The model's git, its clock and what it saw. */
export function world(spec: WorldSpec): World {
  const local = new Set(spec.local);
  const calls: Call[] = [];
  let now = T0;
  const answer = (args: readonly string[]): Answer => {
    const plain = args[0] === "--no-replace-objects" ? args.slice(1) : args;
    if (plain[0] === "fetch") return spec.fetches[plain.slice(-2).join(" ")] ?? UNKNOWN;
    const key = plain.join(" ");
    const scripted = spec.reads[key];
    if (scripted !== undefined) return scripted;
    if (plain[0] === "rev-parse") {
      const rev = plain.at(-1) ?? "";
      const name = rev.endsWith("^{commit}") ? rev.slice(0, -"^{commit}".length) : rev;
      if (!local.has(name)) return MISSING;
      return { rc: 0, out: `${spec.peel?.[name] ?? name}\n` };
    }
    if (plain[0] === "cat-file" && local.has(plain.at(-1) ?? "")) return { rc: 0, out: "commit\n" };
    return UNKNOWN;
  };
  const exec: Exec = (request): ExecOutcome => {
    const limit = request.timeoutMs === GIT_TIMEOUT_MS ? undefined : request.timeoutMs;
    calls.push([
      request.cwd,
      ...request.args,
      limit ?? null,
      request.env["GIT_NO_LAZY_FETCH"] ?? null,
    ]);
    const reply = answer(request.args);
    if ("oserror" in reply) return { kind: "error", message: "spawn git EACCES" };
    const cost = "hang" in reply ? Infinity : (reply.cost ?? 0);
    if (cost * 1000 > (limit ?? Infinity)) {
      now += Math.floor((limit ?? 0) / 250) / 4;
      return { kind: "timeout" };
    }
    if ("hang" in reply)
      throw new Error(`a call without a timeout hangs: ${request.args.join(" ")}`);
    now += cost;
    for (const sha of reply.brings ?? []) local.add(sha);
    return { kind: "exit", status: reply.rc, stdout: bytes(reply.out), stderr: bytes(reply.err) };
  };
  const advance = (seconds: number) => {
    now += seconds;
  };
  return { exec, clock: () => now, advance, calls, local };
}

const root = resolve(fileURLToPath(import.meta.url), "../../../../../..");

const oracle = String.raw`
import contextlib, io, json, math, os, subprocess, sys, time
sys.path.insert(0, os.path.abspath("skills/agent-orchestration/scripts"))
import orch
core = orch._review_outcome.args[0]
base = orch._sibling_module("orch_landing_base")
T0 = 1000.0
MISSING = {"rc": 128, "err": "fatal: Needed a single revision\n"}
UNKNOWN = {"rc": 128, "err": "fatal: bad object\n"}

class World:
    def load(self, spec):
        self.spec, self.local, self.calls, self.now = spec, set(spec["local"]), [], T0

    def answer(self, args):
        plain = args[1:] if args[:1] == ["--no-replace-objects"] else args
        if plain[:1] == ["fetch"]:
            return self.spec["fetches"].get(" ".join(plain[-2:]), UNKNOWN)
        scripted = self.spec["reads"].get(" ".join(plain))
        if scripted is not None:
            return scripted
        if plain[:1] == ["rev-parse"]:
            name = plain[-1].removesuffix("^{commit}")
            if name not in self.local:
                return MISSING
            return {"rc": 0, "out": self.spec.get("peel", {}).get(name, name) + "\n"}
        if plain[:1] == ["cat-file"] and plain[-1] in self.local:
            return {"rc": 0, "out": "commit\n"}
        return UNKNOWN

    def call(self, argv, where, timeout, env):
        args = list(argv[1:])
        if args[:1] == ["-C"]:
            where, args = args[1], args[2:]
        limit = None if timeout is None else math.ceil(timeout * 1000)
        self.calls.append([where, *args, limit, (env or {}).get("GIT_NO_LAZY_FETCH")])
        reply = self.answer(args)
        if reply.get("oserror"):
            raise PermissionError(13, "Permission denied", "git")
        cost = math.inf if reply.get("hang") else reply.get("cost", 0)
        if timeout is not None and cost > timeout:
            self.now += math.floor(timeout * 4) / 4
            raise subprocess.TimeoutExpired(argv, timeout)
        if reply.get("hang"):
            raise RuntimeError("a call without a timeout hangs: " + " ".join(args))
        self.now += cost
        self.local.update(reply.get("brings", ()))
        return reply["rc"], reply.get("out", "").encode("latin1"), reply.get("err", "").encode("latin1")

WORLD = World()

def run(argv, *, cwd=None, env=None, timeout=None, **kw):
    rc, out, err = WORLD.call(argv, cwd, timeout, env)
    text = [part.decode("utf-8").replace("\r\n", "\n").replace("\r", "\n") for part in (out, err)]
    return subprocess.CompletedProcess(argv, rc, *text)

def check_output(argv, *, cwd=None, env=None, timeout=None, **kw):
    rc, out, _ = WORLD.call(argv, cwd, timeout, env)
    if rc:
        raise subprocess.CalledProcessError(rc, argv, out)
    return out

subprocess.run, subprocess.check_output = run, check_output
time.monotonic = lambda: WORLD.now
os.environ.pop("GIT_NO_LAZY_FETCH", None)

def at(offset):
    return None if offset is None else T0 + offset

def call(op):
    item = core.ForgeItem.parse(op["target"]) if op.get("target") else None
    if op["kind"] == "invariant":
        c = op["check"]
        ok, reason = base.is_base_invariant(
            core, "repo", old_tip=c["oldTip"], new_tip=c["newTip"], head=c["head"],
            reviewed_base=c["reviewedBase"], expected_policy_blob=c["expected"],
            live_policy_blob=c["live"], item=item, adapter=op["adapter"],
            require_expected_policy_blob=op["require"], timeout=op["timeout"], deadline=at(op["deadline"]))
        return [ok, reason]
    if op["kind"] == "ensure":
        return sorted(base.ensure_commits_local(
            core, "repo", item, op["shas"], pr_head=op["prHead"], adapter=op["adapter"],
            timeout=op["timeout"], deadline=at(op["deadline"])))
    if op["kind"] == "blob":
        return base.policy_blob_oid_local(core, "repo", op["commit"], deadline=at(op["deadline"]))
    return EXTRA[op["kind"]](op, item)

def one(op):
    WORLD.load(op["world"])
    tokens = (core._git_cache.set({} if op["cache"] else None), core._git_deadline.set(at(op["gitDeadline"])))
    try:
        result = ["ok", call(op)]
    except Exception as exc:
        result = ["raise", type(exc).__name__, str(exc)]
    finally:
        core._git_deadline.reset(tokens[1])
        core._git_cache.reset(tokens[0])
    return [result, WORLD.calls, sorted(WORLD.local)]

EXTRA = {}
`;

/** Python's `[outcome, calls, local commits]` per op; `extra` adds Python that fills `EXTRA`, the
 * calls of other op kinds by kind. */
export function python(ops: readonly unknown[], extra = ""): [unknown[], Call[], string[]][] {
  const script = `${oracle}${extra}\nprint(json.dumps([one(op) for op in json.load(sys.stdin)]))\n`;
  const run = spawnSync("python3", ["-I", "-c", script], {
    cwd: root,
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", AO_NO_DAEMON: "1", PYTHONIOENCODING: "utf-8" },
    input: JSON.stringify(ops),
    maxBuffer: 1 << 28,
  });
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout) as [unknown[], Call[], string[]][];
}
