// Direct (`--write-receipt` without `--plan-ref`) bounded publication session.
import { randomUUID } from "node:crypto";

import type { Entry } from "../review/entry.ts";
import { Defer } from "../review/report-text.ts";
import { deferralReason } from "../shared/result.ts";
import { given, named, type LandArgs } from "./command.ts";
import { LANDING_RECHECK_ATTEMPTS } from "./forge/recheck.ts";
import { planSession, type PlanSession } from "./plan-session.ts";
import type { MergedResultCheck } from "./ports.ts";
import { publishReceipt, type ReceiptRequest } from "./receipt-publication.ts";
import { HOLD, INPUTS_CHANGED } from "./stop.ts";

type Row = Record<string, unknown>;
type Out = (line: string) => void;
type Env = Readonly<Record<string, string | undefined>>;
type Append = (path: string, row: Row, keys: readonly string[]) => void;
type DirectAppend = (path: string, row: Row, keys: readonly string[], key?: string) => void;
type Settle = Readonly<{
  hold: (reason: string, action: string) => number;
  reset: () => void;
  onTimeout: (() => void) | undefined;
  retry: () => string;
}>;
type DirectPorts = Pick<
  ReceiptRequest,
  "locks" | "realpath" | "current" | "inputs" | "finalInputs" | "checkDeadline"
> & {
  readonly stage: NonNullable<ReceiptRequest["output"]>["stage"];
  readonly deadline: () => number | undefined;
  readonly realpathOf: (path: string) => string;
  readonly entries: () => readonly Entry[];
  readonly bindOwnChain: (match: ((row: Readonly<Row>) => boolean) | undefined) => void;
};
export type DirectSession = Readonly<{
  pin: (probe: () => void) => void;
  invalidated: () => boolean;
  reloading: () => void;
  append: (write: DirectAppend, sealKey: boolean) => Append;
  check: (
    make: (out: Out) => MergedResultCheck,
    out: Out,
    env: Env,
    cwd: string,
  ) => MergedResultCheck;
  publish: (target: string, bytes: string, validateEffect: () => void) => void;
  settle: (s: Settle, decide: () => number) => number;
}>;

class ReceiptChanged extends Defer {}
class DirectChurn extends Defer {}

const ENVELOPE: ReadonlySet<string> = new Set(["host_id", "idempotency_key", "skill_version"]);
const CHECK_ENV: readonly string[] = ["PATH", "LANG", "TMPDIR", "TEMP", "TMP"];
const TRANSIENT =
  "_revalidated_chain_state _landing_recovery _last_hold_reason _landing_evidence_revision".split(
    " ",
  );

function asRecord(value: unknown): Row | undefined {
  if (value instanceof Map) {
    const out: Row = {};
    value.forEach((v, k) => {
      if (typeof k === "string") out[k] = v;
    });
    return out;
  }
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Row)
    : undefined;
}

function sameValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left) && Array.isArray(right))
    return left.length === right.length && left.every((item, i) => sameValue(item, right[i]));
  const [a, b] = [asRecord(left), asRecord(right)];
  if (a === undefined || b === undefined) return false;
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every((k) => Object.hasOwn(b, k) && sameValue(a[k], b[k]))
  );
}

function matchesAppended(candidate: unknown, expected: Row, key: string | undefined): boolean {
  const obj = asRecord(candidate);
  if (obj === undefined || (key !== undefined && obj["idempotency_key"] !== key)) return false;
  const stripped: Row = {};
  for (const [k, v] of Object.entries(obj))
    if (!ENVELOPE.has(k) || Object.hasOwn(expected, k)) stripped[k] = v;
  return sameValue(stripped, expected);
}

function settled(s: Settle, error: unknown): number {
  s.reset();
  let why = "the review ledger changed during verification";
  if (error instanceof DirectChurn) why = "review ledger changed continuously";
  else if (error instanceof Defer && error.message === INPUTS_CHANGED)
    why = "the target, range, checkout or landing policy changed during verification";
  return s.hold("review-ledger", `${HOLD}${why}; rerun ${s.retry()}`);
}

export function clearDecisionKeys(a: Row): void {
  for (const key of TRANSIENT) delete a[key];
}

/** Bounded publication session for direct `--write-receipt` landings (without `--plan-ref`). */
export function directSession(
  a: LandArgs,
  ledger: string,
  ports: DirectPorts,
): DirectSession | undefined {
  if (!given(a, "write_receipt") || named(a, "plan_ref")) return undefined;
  let [invalidated, publishing, attempts] = [false, false, 0];
  let probe: (() => void) | undefined;
  let appended: { readonly realpath: string; readonly row: Row; readonly key?: string } | undefined;
  const passed = new Map<string, readonly string[]>();
  const prepareTarget = () => () => true;
  return {
    pin: (check) => void (probe ??= check),
    invalidated: () => invalidated,
    reloading() {
      if (invalidated) {
        invalidated = false;
        return;
      }
      if (++attempts >= LANDING_RECHECK_ATTEMPTS) throw new DirectChurn("direct churn");
    },
    append: (write, sealKey) => (path, row, keys) => {
      const real = ports.realpathOf(path);
      const prev = appended;
      if (
        prev !== undefined &&
        prev.realpath === real &&
        sameValue(row, prev.row) &&
        ports.entries().some(([, entry]) => matchesAppended(entry, prev.row, prev.key))
      )
        return;
      const key = sealKey ? randomUUID().replaceAll("-", "") : undefined;
      write(path, row, keys, key);
      const next = { realpath: real, row: { ...row }, ...(key === undefined ? {} : { key }) };
      appended = next;
      ports.bindOwnChain((candidate) => matchesAppended(candidate, next.row, next.key));
    },
    check: (make, out, env, cwd) => ({
      run: (input) => {
        const { root, tip, head, command, env: names } = input;
        const vals = [...CHECK_ENV, ...names].map((n) => [n, env[n] ?? null]);
        const key = JSON.stringify([cwd, root, tip, head, command, names, vals]);
        const before = passed.get(key);
        if (before !== undefined) return (before.forEach(out), true);
        const lines: string[] = [];
        const ok = make((line) => (lines.push(line), out(line))).run(input);
        if (ok) passed.set(key, lines);
        return ok;
      },
    }),
    publish(target, bytes, validateEffect) {
      if (probe === undefined) throw new Defer(INPUTS_CHANGED);
      publishing = true;
      const { stage, deadline, ...rest } = ports;
      const output = { target, bytes, stage };
      const req = { ...rest, ledger, prepareTarget, probe, validateEffect, output };
      for (;;) {
        if (publishReceipt({ ...req, deadline: deadline() }) === "published") return;
        if (ports.realpath() !== ledger) throw new Defer("review ledger path changed");
        if (++attempts >= LANDING_RECHECK_ATTEMPTS) throw new DirectChurn("direct churn");
        if (ports.current()) continue;
        invalidated = true;
        throw new ReceiptChanged("review ledger changed");
      }
    },
    settle(s, decide) {
      for (;;) {
        try {
          return decide();
        } catch (error) {
          if (error instanceof ReceiptChanged) {
            s.reset();
            continue;
          }
          if (
            error instanceof DirectChurn ||
            (publishing && (error instanceof Defer || deferralReason(error) !== undefined))
          )
            return settled(s, error);
          throw error;
        }
      }
    },
  };
}

type SessionPorts = Omit<
  DirectPorts,
  "inputs" | "finalInputs" | "current" | "entries" | "bindOwnChain"
> & {
  readonly inputs: (final?: boolean) => void;
  readonly snap: {
    readonly advanceIfUnaffected: (current: unknown) => boolean;
    readonly revision: () => number;
    readonly entries: () => readonly Entry[] | undefined;
    readonly setOwnChain: DirectPorts["bindOwnChain"];
  };
};

/** Create the active publication session for `--write-receipt` (plan or direct). */
export function receiptSessions(
  a: LandArgs,
  ledger: string,
  ports: SessionPorts,
): readonly [PlanSession | undefined, DirectSession | undefined, (probe: () => void) => void] {
  const { inputs, snap, ...rest } = ports;
  const current = () => snap.advanceIfUnaffected(snap.revision());
  const finalInputs = () => inputs(true);
  const shared = { ...rest, current, finalInputs };
  const plan = planSession(a, { ...shared, inputs: () => inputs(false) });
  const direct = directSession(a, ledger, {
    ...shared,
    inputs: finalInputs,
    entries: () => snap.entries() ?? [],
    bindOwnChain: snap.setOwnChain,
  });
  return [plan, direct, (probe) => (plan ?? direct)?.pin(probe)];
}
