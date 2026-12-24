// F14's fakes for finish.test.ts and effect-guard.test.ts: every port call lands in `events`, a
// script answers the forge and the closing references, and base-world-harness's scripted git
// serves the live range checks.
import assert from "node:assert/strict";

import { fingerprint } from "../args.ts";
import type { LandArgs } from "../command.ts";
import type { JsonObject } from "../ports.ts";
import { world } from "./base-world-harness.process.test.ts";
import type { Call, WorldSpec } from "./base-world-harness.process.test.ts";
import { finishLanding } from "./entry.ts";
import type {
  FinishInput,
  FinishPorts,
  LandingPreflight,
  OneCallPorts,
  PyJson,
  PyObject,
  StateFiles,
} from "./entry.ts";

export const [B, H, R, N, A1] = ["1a", "2b", "3c", "4d", "5e"].map((pair) => pair.repeat(20)) as [
  string,
  string,
  string,
  string,
  string,
];
export const REF = "github.com/o/r#12";
export const LEDGER = "led/ledger.jsonl";
export const RANGE: Record<string, PyJson> = {
  repo: "github.com/o/r",
  target: REF,
  base: B,
  base_ref: "main",
  head: H,
  merge_queue: true,
  linked_issues: ["github.com/o/r#2", "github.com/o/r#1"],
  draft: false,
};
export const COORDINATES: [string, PyJson][] = [
  ["repo", "github.com/o/r"],
  ["target", REF],
  ["base_tip", B],
  ["base_ref", "main"],
  ["head", H],
  ["ref", REF],
  ["risk", "high"],
];
export const WRITE: LandArgs = {
  ref: REF,
  risk: "high",
  adapter: "/opt/adapter",
  target: REF,
  receipt: null,
  write_receipt: "w.json",
  operation: null,
  forge_state: null,
  ledger: LEDGER,
  base: R,
  head: H,
  _landing_retry_command: "orch.py land-check --retry",
};
export const SAVED: LandArgs = {
  ...WRITE,
  receipt: "r.json",
  write_receipt: null,
  operation: "merge",
};
export const INPUTS: JsonObject = { land: "make land", merged_result_check: null };
export const EVIDENCE: JsonObject = { selected: { reviews: [] }, rounds: [] };
const ACTION = "land now; then announce";
export const dict = (fields: Record<string, PyJson>): PyObject => new Map(Object.entries(fields));

export type Event = readonly unknown[];

/** The ports and what they saw: each port call, the printed lines and the git calls. */
export interface Fakes {
  readonly ports: FinishPorts;
  readonly events: Event[];
  readonly lines: string[];
  readonly calls: Call[];
}

/** The finish's fakes: every call lands in `events`; `script` answers the forge, the closing
 * references, the recheck and the two queue functions. */
export function setup(
  script: Partial<Record<string, (...args: never[]) => unknown>> = {},
  spec: WorldSpec = { local: [B, H], reads: {}, fetches: {} },
): Fakes {
  const events: Event[] = [];
  const lines: string[] = [];
  const files: StateFiles = {
    readJson: () => assert.fail("no read"),
    atomicText: (path, text) => {
      events.push(["write", path, text]);
      (script["write"] as (() => void) | undefined)?.();
    },
    unlink: () => assert.fail("no unlink"),
    exists: () => false,
    realpath: (path) => `/real/${path}`,
    abspath: (path) => `/abs/${path}`,
    makedirs: () => undefined,
  };
  const git = world(spec);
  const call = (name: string, fallback: unknown) =>
    (script[name] as ((...args: unknown[]) => unknown) | undefined) ?? (() => fallback);
  const ports: FinishPorts = {
    queue: {
      files,
      locks: {
        lock: (path, work) => {
          events.push(["lock", path]);
          (script["lock"] as (() => void) | undefined)?.();
          return work();
        },
        tryLock: () => assert.fail("blocking lock only"),
      },
      context: { env: { HOME: "/home/u" }, cwd: "/work" },
      out: (line) => lines.push(line),
      forge: (operation, current, options = {}) => {
        events.push(["forge", operation, current === null ? null : current.get("head"), options]);
        return call("forge", dict(RANGE))(operation, current, options) as PyJson;
      },
      repoDir: (directory) => (directory === "." ? "repo" : directory),
      isBaseInvariant: () => assert.fail("the queue functions are faked"),
      verifyLiveRange: () => assert.fail("the queue functions are faked"),
      validateEffect: (live) => {
        events.push(["effect", live === null ? null : live.get("head")]);
        call("effect", undefined)(live);
      },
      declared: (reason) => void events.push(["declared", reason]),
    },
    git: { exec: git.exec, env: { PATH: "/usr/bin" }, clock: git.clock, gitDeadline: null },
    closingIssues: (target, head, baseRef) => {
      events.push(["closing", target, head, baseRef]);
      return call("closing", ["github.com/o/r#2", "github.com/o/r#1"])() as string[];
    },
    oneCall: new Proxy({} as OneCallPorts, { get: () => assert.fail("see finish-once.test.ts") }),
    recheck: (_a, ledger) => {
      events.push(["recheck", ledger]);
      return call("recheck", null)() as ReturnType<FinishPorts["recheck"]>;
    },
    advicePlan: () => ({ repoDir: "repo" }),
    landingAdvice: (_a, head) => `; advice for ${head}`,
    queueGithub: (queue, _a, current, live, receipt, attestation, land, options) => {
      events.push(["github", current.get("head"), live === current, receipt.get("decision")]);
      events.push(["options", attestation, land, options.regime, options.repoDir]);
      queue.out("queued by github");
      options.beforeMutate?.();
      return call("github", "queued")() as string;
    },
    queueExecutable: (queue, _a, current, saved, receipt, _attestation, options) => {
      events.push(["executable", current.get("head"), saved, receipt.get("decision")]);
      queue.out("queued by the adapter");
      options.beforeMutate?.();
      return call("executable", "queued; run the status command above")() as string;
    },
  };
  return { ports, events, lines, calls: git.calls };
}

export function finish(
  a: LandArgs,
  saved: PyObject | null,
  input: Partial<FinishInput> = {},
  script: Parameters<typeof setup>[0] = {},
  moved: { readonly spec?: WorldSpec; readonly preflight?: Partial<LandingPreflight> } = {},
): Fakes & { readonly got: unknown } {
  const run = setup(script, moved.spec);
  const preflight: LandingPreflight = {
    item: { repo: "github.com/o/r", itemId: "12" },
    current: dict(RANGE),
    coordinates: COORDINATES,
    ...moved.preflight,
    saved,
  };
  const full: FinishInput = {
    repo: "github.com/o/r",
    inputs: INPUTS,
    evidence: EVIDENCE,
    action: ACTION,
    attestation: null,
    admission: { ledgerRealpath: "/real/led/ledger.jsonl", raw: a },
    ...input,
  };
  try {
    return { got: finishLanding(run.ports, { ...a }, preflight, full), ...run };
  } catch (error) {
    return { got: error, ...run };
  }
}

/** The F14.2 decision for the fakes' range, policy and evidence. */
export function decision(
  extra: Record<string, PyJson> = {},
  inputs = INPUTS,
  evidence = EVIDENCE,
): Map<string, PyJson> {
  return new Map<string, PyJson>([
    ["version", 1],
    ["decision", "land"],
    ...COORDINATES,
    ["base", R],
    ["ledger_repo", "github.com/o/r"],
    ["linked_issues", ["github.com/o/r#1", "github.com/o/r#2"]],
    ["policy", fingerprint(inputs)],
    ["evidence", fingerprint(evidence)],
    ...Object.entries(extra),
  ]);
}

export const passed = (action: string): Record<string, PyJson> => ({
  rc: 0,
  action,
  recorded: null,
  lastReason: null,
  passed: true,
});
export const held = (reason: string, action: string): Record<string, PyJson> => ({
  rc: 3,
  action: "hold landing; " + action,
  recorded: reason,
  lastReason: reason,
  withoutInputs: true,
});
