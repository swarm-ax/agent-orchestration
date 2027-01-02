// Direct (`--write-receipt` without `--plan-ref`) bounded publication session.
import { randomUUID } from "node:crypto";

import { AppendFailed } from "../ledger/store.ts";
import type { Entry } from "../review/entry.ts";
import { Defer } from "../review/report-text.ts";
import { ReviewsLockTimeoutError } from "../review/reviews-lock.ts";
import { deferralReason } from "../shared/result.ts";
import {
  given,
  HOLD,
  INPUTS_CHANGED,
  LandingTimeout,
  named,
  type LandArgs,
  type MergedResultCheck,
} from "./entry.ts";
import * as f from "./forge/entry.ts";
import { planSession, type PlanSession } from "./plan-session.ts";
import { publishReceipt, type ReceiptRequest } from "./receipt-publication.ts";

type Row = Record<string, unknown>;
type Out = (line: string) => void;
type DirectAppend = (path: string, row: Row, keys: readonly string[], key?: string) => void;
type Settle = Readonly<{
  hold: (reason: string, action: string, rec?: boolean) => number;
  reset: () => void;
  onTimeout: (() => void) | undefined;
  retry: () => string;
}>;
type SharedPorts = Pick<ReceiptRequest, "locks" | "realpath" | "checkDeadline"> & {
  readonly stage: NonNullable<ReceiptRequest["output"]>["stage"];
  readonly deadline: () => number | undefined;
  readonly realpathOf: (path: string) => string;
};
type DirectPorts = SharedPorts &
  Pick<ReceiptRequest, "current" | "inputs" | "finalInputs"> & {
    readonly entries: () => readonly Entry[];
    readonly bindOwnChain: (match: ((row: Readonly<Row>) => boolean) | undefined) => void;
  };
export type DirectSession = Readonly<{
  pin: (probe: () => void) => void;
  invalidated: () => boolean;
  retrying: () => boolean;
  reloading: () => void;
  append: (write: DirectAppend, seal: boolean) => (p: string, r: Row, k: readonly string[]) => void;
  check: (
    mk: (out: Out) => MergedResultCheck,
    out: Out,
    env: Readonly<Record<string, string | undefined>>,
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
function asRecord(v: unknown): Row | undefined {
  if (v instanceof Map) {
    const out: Row = {};
    for (const k of v.keys()) if (typeof k === "string") out[k] = v.get(k);
    return out;
  }
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Row) : undefined;
}

function sameValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left) && Array.isArray(right))
    return left.length === right.length && left.every((item, i) => sameValue(item, right[i]));
  const [a, b] = [asRecord(left), asRecord(right)];
  if (!a || !b) return false;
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

function settled(s: Settle, err: unknown): number {
  s.reset();
  const expired = HOLD + "wait-checks budget expired";
  if (err instanceof ReviewsLockTimeoutError) {
    s.onTimeout?.();
    if (err.deadlineExpired) return s.hold("checks-pending", expired, false);
    const wait = `wait for the orch process holding ${err.path}, then rerun`;
    return s.hold("review-ledger", `${HOLD}${wait}; the lock stayed busy`, false);
  }
  if (err instanceof f.PyTimeoutError || err instanceof LandingTimeout)
    return s.hold("checks-pending", expired);
  if (err instanceof f.PyValueError) {
    const r = err instanceof f.PendingRequiredChecks ? "checks-pending" : "receipt-or-forge";
    return s.hold(r, `${HOLD}${err.message}; rerun ${s.retry()}`);
  }
  if (err instanceof f.PyOSError || err instanceof AppendFailed) {
    const bad = err instanceof f.LandingLockUnusable;
    const msg = bad ? err.message : `restore access to the review ledger; rerun ${s.retry()}`;
    return s.hold(bad ? "receipt-unwritable" : "review-ledger", HOLD + msg, false);
  }
  if (!(err instanceof Defer) && deferralReason(err) === undefined) throw err;
  let why = "the review ledger changed during verification";
  if (err instanceof DirectChurn) why = "review ledger changed continuously";
  else if (err instanceof Defer && err.message === INPUTS_CHANGED)
    why = "the target, range, checkout or landing policy changed during verification";
  return s.hold("review-ledger", `${HOLD}${why}; rerun ${s.retry()}`);
}

export function clearDecisionKeys(a: Row): void {
  for (const k of TRANSIENT) delete a[k];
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
  const [passed, prepareTarget] = [new Map<string, readonly string[]>(), () => () => true];
  return {
    pin: (check) => void (probe ??= check),
    invalidated: () => invalidated,
    retrying: () => publishing,
    reloading() {
      if (invalidated) return void (invalidated = false);
      if (++attempts >= f.LANDING_RECHECK_ATTEMPTS) throw new DirectChurn("direct churn");
    },
    append: (write, sealKey) => (path, row, keys) => {
      const [real, prev] = [ports.realpathOf(path), appended];
      const hasPrev = ([, e]: Entry) =>
        prev !== undefined && matchesAppended(e, prev.row, prev.key);
      if (
        prev &&
        prev.realpath === real &&
        sameValue(row, prev.row) &&
        ports.entries().some(hasPrev)
      )
        return;
      const key = sealKey ? randomUUID().replaceAll("-", "") : undefined;
      write(path, row, keys, key);
      const next = { realpath: real, row: { ...row }, ...(key === undefined ? {} : { key }) };
      ports.bindOwnChain((candidate) => matchesAppended(candidate, next.row, next.key));
      appended = next;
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
      publishing = true;
      if (probe === undefined) throw new Defer(INPUTS_CHANGED);
      const { stage, deadline, ...rest } = ports;
      const output = { target, bytes, stage };
      const req = { ...rest, ledger, prepareTarget, probe, validateEffect, output };
      for (;;) {
        if (publishReceipt({ ...req, deadline: deadline() }) === "published") return;
        if (ports.realpath() !== ledger) throw new Defer("review ledger path changed");
        if (++attempts >= f.LANDING_RECHECK_ATTEMPTS) throw new DirectChurn("direct churn");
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
          if (error instanceof ReceiptChanged) s.reset();
          else if (error instanceof DirectChurn || publishing) return settled(s, error);
          else throw error;
        }
      }
    },
  };
}

type SessionPorts = SharedPorts & {
  readonly inputs: (final?: boolean) => void;
  readonly snap: {
    readonly advanceIfUnaffected: (current: unknown) => boolean;
    readonly revision: () => number;
    readonly entries: () => readonly Entry[] | undefined;
    readonly setOwnChain: DirectPorts["bindOwnChain"];
  };
};

export function receiptSessions(
  a: LandArgs,
  ledger: string,
  { inputs, snap, ...rest }: SessionPorts,
): readonly [PlanSession | undefined, DirectSession | undefined, (probe: () => void) => void] {
  const finalInputs = () => inputs(true);
  const shared = { ...rest, current: () => snap.advanceIfUnaffected(snap.revision()), finalInputs };
  const plan = planSession(a, { ...shared, inputs: () => inputs(false) });
  const entries = () => snap.entries() ?? [];
  const bindOwnChain = snap.setOwnChain;
  const direct = directSession(a, ledger, {
    ...shared,
    inputs: finalInputs,
    entries,
    bindOwnChain,
  });
  return [plan, direct, (probe) => (plan ?? direct)?.pin(probe)];
}
