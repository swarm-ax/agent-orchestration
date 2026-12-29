import { isDeepStrictEqual } from "node:util";

import { isWriteGuardOutput } from "../write-guard.ts";
import type { Ran } from "./box.ts";
import { touched, UNREAD, type Tree } from "./tree.ts";

export type Snapshot = Readonly<Ran> & {
  readonly before: Tree;
  readonly after: Tree;
  readonly ledger: string | undefined;
  readonly forge: string;
  readonly bridge: boolean;
};

interface Reply {
  readonly exit: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly ledger: string | RegExp | undefined;
  readonly writes: readonly string[];
}

type DeliberateDifference = {
  readonly difference: "D-3391-short-ref";
  readonly python: readonly [Reply, Reply];
  readonly candidate: Pick<Snapshot, "stdout" | "ledger">;
};

type Ordinary = "answer" | { readonly exit: number; readonly reason: string };
export type Expected = Ordinary | DeliberateDifference;
export type Pair = readonly [Snapshot, Snapshot];

function invalid(run: Snapshot): string | undefined {
  if (run.overflowed) return "process output exceeded the capture limit";
  if (!run.started || run.exit < 0) return "process did not complete";
  if (run.bridge) return "invoked the Python bridge";
  if (isWriteGuardOutput(run.stderr)) return "engine tried to defer after writing";
  for (const tree of [run.before, run.after])
    for (const [path, entry] of tree)
      if (entry.digest === UNREAD || entry.kind === "other") return `could not snapshot ${path}`;
  return undefined;
}

function treeDiff(left: Tree, right: Tree): string | undefined {
  for (const path of [...new Set([...left.keys(), ...right.keys()])].sort()) {
    const a = left.get(path);
    const b = right.get(path);
    if (a?.kind !== b?.kind || a?.mode !== b?.mode || a?.digest !== b?.digest)
      return `file ${path} differs`;
  }
  return undefined;
}

function differs(want: Snapshot, got: Snapshot): string | undefined {
  if (want.exit !== got.exit) return `exit ${got.exit}, Python exit ${want.exit}`;
  if (want.stdout !== got.stdout) return "stdout differs";
  if (want.stderr !== got.stderr) return "stderr differs";
  if (want.ledger !== got.ledger) return "ledger bytes differ";
  if (want.forge !== got.forge) return "forge calls differ";
  const tree = treeDiff(want.after, got.after);
  if (tree !== undefined) return tree;
  if (!isDeepStrictEqual(touched(want.before, want.after), touched(got.before, got.after)))
    return "written paths differ";
  return undefined;
}

const deferReason = (run: Snapshot): string | undefined =>
  /^error: ([^\n]+)\naction: this orch [^\n]+ call is not ported to the engine; rerun with AO_ALLOW_PYTHON unset so Python answers\n$/u.exec(
    run.stderr,
  )?.[1] ??
  /^error: (invalid arguments for orch [^\n]+)\naction: run orch [^\n]+ --help and correct the arguments\n$/u.exec(
    run.stderr,
  )?.[1];

function candidateDiff(
  expected: Ordinary,
  python: Snapshot,
  base: Snapshot,
  candidate: Snapshot,
  baseDiff: string | undefined,
): string | undefined {
  const fault = invalid(candidate);
  if (fault !== undefined) return fault;
  const reason = deferReason(candidate);
  if (expected === "answer")
    return reason === undefined ? differs(python, candidate) : `candidate deferred (${reason})`;
  if (reason !== expected.reason) return "deferral reason differs";
  if (candidate.exit !== expected.exit)
    return `deferral exit ${candidate.exit}, expected ${expected.exit}`;
  if (candidate.stdout !== "") return "deferral printed stdout";
  if (candidate.forge !== "") return "deferral called the forge";
  const write =
    touched(candidate.before, candidate.after)[0] ??
    [...candidate.after].find(
      ([path, entry]) => entry.ctime !== candidate.before.get(path)?.ctime,
    )?.[0];
  if (write !== undefined) return `deferral wrote ${write}`;
  if (baseDiff === undefined && deferReason(base) === undefined)
    return "candidate deferred where base and Python agree";
  return undefined;
}

export interface PhaseResult {
  readonly phase: "first" | "retry";
  readonly base: string;
  readonly failure: string | undefined;
  readonly difference?: DeliberateDifference["difference"];
}

export function exactReply(want: Reply, run: Snapshot): string | undefined {
  if (run.exit !== want.exit) return `exit ${run.exit}, expected ${want.exit}`;
  if (run.stdout !== want.stdout) return "stdout differs from the declared reply";
  if (run.stderr !== want.stderr) return "stderr differs from the declared reply";
  const ledgerMatches =
    want.ledger instanceof RegExp
      ? run.ledger !== undefined && want.ledger.exec(run.ledger)?.[0] === run.ledger
      : run.ledger === want.ledger;
  if (!ledgerMatches) return "ledger bytes differ from the declared reply";
  if (run.forge !== "") return "called the forge";
  const writes = new Set(touched(run.before, run.after));
  for (const [path, entry] of run.after)
    if (entry.ctime !== run.before.get(path)?.ctime) writes.add(path);
  if (!isDeepStrictEqual([...writes].sort(), [...want.writes].sort()))
    return `written paths differ from the declared reply (got ${[...writes].sort().join(", ")})`;
  for (const path of writes) {
    const before = run.before.get(path);
    const after = run.after.get(path);
    if (before?.kind !== after?.kind || before?.mode !== after?.mode)
      return `file ${path} changed kind or mode`;
  }
  return undefined;
}

export function compareRuns(
  expected: Expected,
  python: Pair,
  base: Pair,
  candidate: Pair,
): PhaseResult[] {
  return ([0, 1] as const).map((index) => {
    const [py, old, next] = [python[index], base[index], candidate[index]];
    const pyFault = invalid(py);
    const baseFault = invalid(old);
    const baseDiff = baseFault ?? differs(py, old);
    const phase = {
      phase: index === 0 ? "first" : "retry",
      base: baseDiff ?? "matches Python",
    } as const;
    if (pyFault !== undefined) return { ...phase, failure: `Python: ${pyFault}` };
    if (baseFault !== undefined) return { ...phase, failure: `base: ${baseFault}` };
    if (expected === "answer" || !("difference" in expected))
      return { ...phase, failure: candidateDiff(expected, py, old, next, baseDiff) };
    const oracle = exactReply(expected.python[index], py);
    if (oracle !== undefined) return { ...phase, failure: `Python: ${oracle}` };
    const failure =
      invalid(next) ?? exactReply({ ...expected.candidate, exit: 3, stderr: "", writes: [] }, next);
    return failure === undefined
      ? { ...phase, failure, difference: expected.difference }
      : { ...phase, failure };
  });
}
