// The fakes admission.test.ts and admission-defers.test.ts share: a one-call namespace, its
// admission path and a port record whose every call lands in `events`.
import assert from "node:assert/strict";

import { admissionPath } from "../args.ts";
import type { LandArgs } from "../command.ts";
import { PyValueError } from "./entry.ts";
import type { Admission, AdmissionPorts, PyJson, PyObject, StateFiles } from "./entry.ts";

export const [B, H, X] = ["1a", "2b", "3c"].map((pair) => pair.repeat(20)) as [
  string,
  string,
  string,
];
export const REF = "github.com/o/r#12";
export const LEDGER = "/led/ledger.jsonl";
export const A: LandArgs = {
  ref: REF,
  target: REF,
  adapter: "/opt/adapter",
  operation: "merge",
  receipt: null,
  write_receipt: null,
  forge_state: null,
  base: B,
  head: H,
  repo: null,
  repo_name: "github.com/o/r",
  _linked_issues: ["github.com/o/r#1"],
};
export const ADMISSION: Admission = { ledgerRealpath: LEDGER, raw: A };
export const PATH = admissionPath(A, LEDGER);
export const dict = (fields: Record<string, PyJson>): PyObject => new Map(Object.entries(fields));
export const STATE = dict({
  repo: "github.com/o/r",
  target: REF,
  base: B,
  base_ref: "main",
  head: H,
  merge_queue: true,
  linked_issues: ["github.com/o/r#1"],
  draft: false,
});
export const fix = (base: PyJson, head: PyJson): string =>
  `fix ${JSON.stringify(["/repo", "github.com/o/r", REF, base, head])}`;

type Event = readonly unknown[];
export type Script = Partial<Record<string, (...args: never[]) => unknown>>;
/** The ports and what they recorded. */
export type Fakes = { ports: AdmissionPorts; events: Event[]; lines: string[] };
/** An entry point's result or error, the namespace copy it ran on and the fakes' record. */
export type Attempt = Fakes & { got: unknown; a: Record<string, unknown> };

/** The admission's fakes: every call lands in `events`; `script` answers them. */
export function setup(script: Script = {}): Fakes {
  const events: Event[] = [];
  const lines: string[] = [];
  const call = (name: string, fallback: unknown) =>
    (script[name] as ((...args: unknown[]) => unknown) | undefined) ?? (() => fallback);
  const files: StateFiles = {
    readJson: (path) => {
      events.push(["read", path]);
      return call("read", dict({ head: H, base_ref: "main" }))() as PyJson;
    },
    atomicText: (path, text, kept) => {
      assert.equal(kept, true, "a replay needs the admission to be there");
      events.push(["write", path, text]);
      call("write", undefined)();
    },
    unlink: () => assert.fail("no unlink"),
    exists: () => false,
    realpath: (path) => path,
    abspath: (path) => path,
    makedirs: () => undefined,
  };
  const ports: AdmissionPorts = {
    files,
    context: { env: { HOME: "/home/u" }, cwd: "/work" },
    out: (line) => lines.push(line),
    forge: (a, operation, current, options = {}) => {
      const head = current === null ? null : (current.get("head") ?? null);
      events.push(["forge", operation, a["target"], head, options.deadline ?? null]);
      return call("forge", dict({ status: "not admitted" }))(operation, a) as PyJson;
    },
    repoDir: (directory) => (directory === "." ? "/repo" : directory),
    validateEffect: (live) => {
      events.push(["effect", live.get("head")]);
      call("effect", undefined)();
    },
    landingState: (target, options) => {
      events.push(["state", target, options.retryRemoved ?? null, options.deadline ?? null]);
      const got = call("state", [H, "main", "open", ["github.com/o/r#1"]])(options);
      return got as ReturnType<AdmissionPorts["landingState"]>;
    },
    closingIssues: (target, head, baseRef) => {
      events.push(["closing", target, head, baseRef]);
      return call("closing", ["github.com/o/r#1"])() as PyJson[];
    },
    reviewFix: (_a, repoDir, repo, ref, base, head) =>
      `fix ${JSON.stringify([repoDir, repo, ref, base, head])}`,
  };
  return { ports, events, lines };
}

/** `run(ports, a)` on a copy of `a`: what it returned or threw, the copy and the fakes' record. */
export function attempt<T>(
  run: (ports: AdmissionPorts, a: Record<string, unknown>) => T,
  a: LandArgs = A,
  script: Script = {},
): Attempt {
  const fakes = setup(script);
  const copy: Record<string, unknown> = { ...a };
  try {
    return { got: run(fakes.ports, copy), a: copy, ...fakes };
  } catch (error) {
    return { got: error, a: copy, ...fakes };
  }
}

export const valueError = (got: unknown, message: string): void => {
  assert.ok(got instanceof PyValueError, String(got));
  assert.equal(got.message, message);
};
