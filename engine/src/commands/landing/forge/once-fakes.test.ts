// Fakes for one-call landing's execution rows (once.test.ts and once-wait.test.ts): every port call
// lands in `events`, a script answers the forge, GitHub's state, the attempt marker, the ledger
// recheck and the lock, and base-world-harness's scripted git serves the live range checks.
import type { LandArgs } from "../command.ts";
import type { LandingStop } from "../stop.ts";
import { world } from "./base-world-harness.process.test.ts";
import type { WorldSpec } from "./base-world-harness.process.test.ts";
import { executeOneCall, PyFileNotFoundError } from "./entry.ts";
import type {
  Admission,
  AdvicePlan,
  ForgeCallOptions,
  LandingState,
  OneCallInput,
  OneCallPorts,
  PyJson,
  PyObject,
} from "./entry.ts";

export const [B, H, N] = ["1a", "2b", "4d"].map((pair) => pair.repeat(20)) as [
  string,
  string,
  string,
];
export const REF = "github.com/o/r#12";
export const LEDGER = "led/ledger.jsonl";
export const ISSUES = ["github.com/o/r#1", "github.com/o/r#2"];
export const dict = (fields: Record<string, PyJson>): PyObject => new Map(Object.entries(fields));
export const RANGE: Record<string, PyJson> = {
  repo: "github.com/o/r",
  target: REF,
  base: B,
  base_ref: "main",
  head: H,
  merge_queue: true,
  linked_issues: ISSUES,
  draft: false,
};
/** An executable adapter's one-call namespace. */
export const A: LandArgs = {
  ref: REF,
  risk: "high",
  adapter: "/opt/adapter",
  target: REF,
  ledger: LEDGER,
  base: B,
  head: H,
  operation: "merge",
  receipt: null,
  write_receipt: null,
  retry_removed: null,
  wait_checks: false,
  json: false,
  _linked_issues: ISSUES,
  _landing_retry_command: "orch.py land-check --retry",
};
export const GITHUB: LandArgs = { ...A, adapter: "github" };
export const ADMISSION: Admission = { ledgerRealpath: "/real/led/ledger.jsonl", raw: A };

export type Event = readonly unknown[];
/** A port's scripted answer: called with what the port saw, it returns or throws. */
export type Script = Partial<Record<string, (...args: never[]) => unknown>>;

export interface Fakes {
  readonly ports: OneCallPorts;
  readonly events: Event[];
  readonly lines: string[];
  /** Each forge call's operation and options. */
  readonly forges: [string, ForgeCallOptions][];
  /** The fake clock's time. */
  readonly now: () => number;
  /** The reasons the port declared where it held in place of a Defer. */
  readonly declared: string[];
}

/** The ports; `script.forge(operation, a, options, advance)` answers the forge (`advance(seconds)`
 * moves the clock as a slow call does), `script.state()` GitHub's
 * landing state, `script.marker()` the marker read, `script.recheck()` the recheck,
 * `script.lock()` whether a bounded lock is free (true by default) and `script.blocking()` runs as
 * a blocking lock is taken, `script.plan(a)` reads the worktree advice's settings and
 * `script.advice(head, plan)` gives the advice; `script.effect(live)` runs as the effect guard. */
export function setup(
  script: Script = {},
  spec: WorldSpec = { local: [B, H], reads: {}, fetches: {} },
): Fakes {
  const events: Event[] = [];
  const lines: string[] = [];
  const forges: [string, ForgeCallOptions][] = [];
  const declared: string[] = [];
  let now = 0;
  const call = (name: string, fallback: unknown) =>
    (script[name] as ((...args: unknown[]) => unknown) | undefined) ?? (() => fallback);
  const git = world(spec);
  const ports: OneCallPorts = {
    files: {
      readJson: (path) => {
        events.push(["read", path]);
        const marker = script["marker"] as (() => PyJson) | undefined;
        if (marker === undefined) throw new PyFileNotFoundError("no marker");
        return marker();
      },
      atomicText: (path, text) => {
        events.push(["write", path, text]);
        call("write", undefined)(path);
      },
      unlink: (path) => void events.push(["unlink", path]),
      exists: () => false,
      realpath: (path) => `/real/${path}`,
      abspath: (path) => `/abs/${path}`,
      makedirs: () => undefined,
    },
    context: { env: { HOME: "/home/u" }, cwd: "/work" },
    out: (line) => lines.push(line),
    forge: (a, operation, current, options = {}) => {
      events.push(["forge", operation, current === null ? null : current.get("head")]);
      forges.push([operation, options]);
      const fallback = operation === "status" ? dict({ status: "not admitted" }) : dict(RANGE);
      const advance = (seconds: number) => {
        now += seconds;
      };
      return call("forge", fallback)(operation, a, options, advance) as PyJson;
    },
    repoDir: (directory) => (directory === "." ? "repo" : directory),
    validateEffect: (live) => {
      events.push(["effect", live.get("head")]);
      call("effect", undefined)(live);
    },
    landingState: (target, options) => {
      events.push(["state", target, options.retryRemoved ?? null]);
      return call("state", [H, "main", "open", ISSUES])(options) as LandingState;
    },
    closingIssues: () => {
      throw new Error("one-call execution reads no closing references");
    },
    reviewFix: (_a, _root, _repo, _ref, _base, head) => `review-fix ${String(head)}`,
    locks: {
      lock: (path, work) => {
        events.push(["lock", path]);
        call("blocking", undefined)();
        return work();
      },
      tryLock: (path, work) => {
        events.push(["try", path]);
        return call("lock", true)() === true ? { value: work() } : undefined;
      },
    },
    clock: {
      monotonic: () => now,
      sleep: (seconds) => {
        events.push(["sleep", seconds]);
        now += seconds;
      },
    },
    git: { exec: git.exec, env: { PATH: "/usr/bin" }, clock: git.clock, gitDeadline: null },
    recheck: (_a, ledger, deadline) => {
      events.push(["recheck", ledger, deadline ?? null]);
      return call("recheck", null)() as LandingStop | null;
    },
    advicePlan: (a) => call("plan", { repoDir: "repo" })(a) as AdvicePlan,
    landingAdvice: (_a, head, plan) => call("advice", `; advice for ${head}`)(head, plan) as string,
    declared: (reason) => void declared.push(reason),
  };
  return { ports, events, lines, forges, now: () => now, declared };
}

/** One execution: what it returned or threw, the namespace afterwards and the fakes. */
export type Run = Fakes & { readonly got: unknown; readonly a: LandArgs };

/** `executeOneCall` on a copy of `a`, with `input` over the merge defaults. */
export function execute(
  a: LandArgs,
  input: Partial<OneCallInput> = {},
  script: Script = {},
  spec?: WorldSpec,
): Run {
  const fakes = setup(script, spec);
  const copy = { ...a };
  const full: OneCallInput = {
    current: dict(RANGE),
    useQueue: false,
    attestation: null,
    inputs: { merged_result_check: null },
    admission: ADMISSION,
    ...input,
  };
  try {
    return { ...fakes, got: executeOneCall(fakes.ports, copy, full), a: copy };
  } catch (error) {
    return { ...fakes, got: error, a: copy };
  }
}

/** The stop a passed execution returns. */
export const PASSED: LandingStop = {
  rc: 0,
  action: null,
  recorded: null,
  lastReason: null,
  passed: true,
};
