// Direct (`--write-receipt` without `--plan-ref`) bounded publication session.
import { randomUUID } from "node:crypto";

import { AppendFailed } from "../ledger/store.ts";
import type { Entry } from "../review/entry.ts";
import { Defer } from "../review/report-text.ts";
import { ReviewsLockTimeoutError } from "../review/reviews-lock.ts";
import { deferralReason } from "../shared/result.ts";
import * as ld from "./entry.ts";
import * as f from "./forge/entry.ts";
import { planSession, type PlanSession } from "./plan-session.ts";
import { publishReceipt, type ReceiptRequest } from "./receipt-publication.ts";

type Row = Record<string, unknown>;
type Out = (l: string) => void;
type Env = Readonly<Record<string, string | undefined>>;
type MR = ld.MergedResultCheck;
type AppendFn = (p: string, r: Row, k: readonly string[], key?: string) => void;
type Settle = {
  hold: (r: string, act: string, rec?: boolean) => number;
  reset: () => void;
  onTimeout: (() => void) | undefined;
  retry: () => string;
};
type SessionPorts = Pick<ReceiptRequest, "locks" | "realpath" | "checkDeadline"> & {
  stage: NonNullable<ReceiptRequest["output"]>["stage"];
  deadline: () => number | undefined;
  realpathOf: (path: string) => string;
  inputs: (final?: boolean) => void;
  snap: {
    advanceIfUnaffected: (cur: unknown) => boolean;
    revision: () => number;
    entries: () => readonly Entry[] | undefined;
    setOwnChain: (match: ((row: Readonly<Row>) => boolean) | undefined) => void;
  };
};
export type DirectSession = {
  pin: (probe: () => void) => void;
  invalidated: () => boolean;
  retrying: () => boolean;
  reloading: () => void;
  append: (w: AppendFn, s: boolean) => (p: string, r: Row, k: readonly string[]) => void;
  check: (mk: (o: Out) => MR, o: Out, e: Env, cwd: string) => MR;
  publish: (target: string, bytes: string, validateEffect: () => void) => void;
  settle: (s: Settle, decide: () => number) => number;
};
class ReceiptChanged extends Defer {}
class DirectChurn extends Defer {}
const ENVELOPE = new Set(["host_id", "idempotency_key", "skill_version"]);
const CHECK_ENV = ["PATH", "LANG", "TMPDIR", "TEMP", "TMP"];

function asRecord(v: unknown): Row | undefined {
  if (!(v instanceof Map))
    return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Row) : undefined;
  const out: Row = {};
  for (const k of v.keys()) if (typeof k === "string") out[k] = v.get(k);
  return out;
}
function sameValue(l: unknown, r: unknown): boolean {
  if (Object.is(l, r)) return true;
  if (Array.isArray(l) && Array.isArray(r))
    return l.length === r.length && l.every((x, i) => sameValue(x, r[i]));
  const [a, b] = [asRecord(l), asRecord(r)];
  if (!a || !b) return false;
  const has = (k: string) => Object.hasOwn(b, k) && sameValue(a[k], b[k]);
  return Object.keys(a).length === Object.keys(b).length && Object.keys(a).every(has);
}
function matchesAppended(cand: unknown, expected: Row, key: string | undefined): boolean {
  const obj = asRecord(cand);
  if (!obj || (key !== undefined && obj["idempotency_key"] !== key)) return false;
  const stripped: Row = {};
  for (const [k, v] of Object.entries(obj))
    if (!ENVELOPE.has(k) || Object.hasOwn(expected, k)) stripped[k] = v;
  return sameValue(stripped, expected);
}
const unwrapLock = (e: unknown): unknown =>
  e instanceof Defer && e.cause instanceof ReviewsLockTimeoutError ? e.cause : e;
function settled(s: Settle, raw: unknown): number {
  s.reset();
  const [err, exp] = [unwrapLock(raw), ld.HOLD + "wait-checks budget expired"];
  if (err instanceof ReviewsLockTimeoutError) {
    s.onTimeout?.();
    const busy = `${ld.HOLD}wait for the orch process holding ${err.path}, then rerun; the lock stayed busy`;
    const [r, msg] = err.deadlineExpired ? ["checks-pending", exp] : ["review-ledger", busy];
    return s.hold(r, msg, err.deadlineExpired);
  }
  if (err instanceof f.PyTimeoutError || err instanceof ld.LandingTimeout)
    return s.hold("checks-pending", exp);
  if (err instanceof f.PyValueError)
    return s.hold(
      err instanceof f.PendingRequiredChecks ? "checks-pending" : "receipt-or-forge",
      `${ld.HOLD}${err.message}; rerun ${s.retry()}`,
    );
  if (err instanceof f.PyOSError || err instanceof AppendFailed) {
    const bad = err instanceof f.LandingLockUnusable;
    const msg = bad ? err.message : `restore access to the review ledger; rerun ${s.retry()}`;
    return s.hold(bad ? "receipt-unwritable" : "review-ledger", ld.HOLD + msg, false);
  }
  if (!(err instanceof Defer) && deferralReason(err) === undefined) throw err;
  const why =
    err instanceof DirectChurn
      ? "review ledger changed continuously"
      : err instanceof Defer && err.message === ld.INPUTS_CHANGED
        ? "the target, range, checkout or landing policy changed during verification"
        : "the review ledger changed during verification";
  return s.hold("review-ledger", `${ld.HOLD}${why}; rerun ${s.retry()}`);
}
const CLEAR =
  "_revalidated_chain_state _landing_recovery _last_hold_reason _landing_evidence_revision";
export function clearDecisionKeys(a: Row): void {
  for (const k of CLEAR.split(" ")) delete a[k];
}
function directSession(
  a: ld.LandArgs,
  ledger: string,
  p: Omit<SessionPorts, "inputs" | "snap" | "realpathOf"> &
    Pick<ReceiptRequest, "current" | "inputs" | "finalInputs">,
  snap: SessionPorts["snap"],
  realpathOf: SessionPorts["realpathOf"],
): DirectSession | undefined {
  if (!ld.given(a, "write_receipt") || ld.named(a, "plan_ref")) return undefined;
  let [invalidated, publishing, retrying, attempts] = [false, false, false, 0];
  let probe: (() => void) | undefined;
  let appended: { realpath: string; row: Row; key?: string } | undefined;
  const [passed, prepareTarget] = [new Map<string, readonly string[]>(), () => () => true];
  return {
    pin: (check) => void (probe ??= check),
    invalidated: () => invalidated,
    retrying: () => retrying,
    reloading() {
      if (invalidated) return void (invalidated = false);
      if (++attempts >= f.LANDING_RECHECK_ATTEMPTS) throw new DirectChurn("direct churn");
    },
    append: (write, seal) => (path, row, keys) => {
      const [real, prev] = [realpathOf(path), appended];
      const hit = ([, e]: Entry) => prev !== undefined && matchesAppended(e, prev.row, prev.key);
      const same = prev !== undefined && prev.realpath === real && sameValue(row, prev.row);
      if (same && (snap.entries() ?? []).some(hit)) return;
      const key = seal ? randomUUID().replaceAll("-", "") : undefined;
      write(path, row, keys, key);
      const next = { realpath: real, row: { ...row }, ...(key === undefined ? {} : { key }) };
      snap.setOwnChain((c) => matchesAppended(c, next.row, next.key));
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
      if (probe === undefined) throw new Defer(ld.INPUTS_CHANGED);
      const { stage, deadline, ...rest } = p;
      const output = { target, bytes, stage };
      const req = { ...rest, ledger, prepareTarget, probe, validateEffect, output };
      for (;;) {
        if (publishReceipt({ ...req, deadline: deadline() }) === "published")
          return void (publishing = false);
        if (p.realpath() !== ledger) throw new Defer("review ledger path changed");
        if (++attempts >= f.LANDING_RECHECK_ATTEMPTS) throw new DirectChurn("direct churn");
        if (p.current()) continue;
        [invalidated, retrying, publishing] = [true, true, false];
        throw new ReceiptChanged("review ledger changed");
      }
    },
    settle(s, decide) {
      for (;;) {
        try {
          return decide();
        } catch (error) {
          if (error instanceof ReceiptChanged) s.reset();
          else if (error instanceof DirectChurn || publishing || retrying) return settled(s, error);
          else throw unwrapLock(error);
        }
      }
    },
  };
}
export function receiptSessions(
  a: ld.LandArgs,
  ledger: string,
  { inputs, snap, realpathOf, ...rest }: SessionPorts,
): readonly [PlanSession | undefined, DirectSession | undefined, (probe: () => void) => void] {
  const current = () => snap.advanceIfUnaffected(snap.revision());
  const finalInputs = () => inputs(true);
  const shared = { ...rest, current, finalInputs };
  const plan = planSession(a, { ...shared, inputs: () => inputs(false) });
  const direct = directSession(a, ledger, { ...shared, inputs: finalInputs }, snap, realpathOf);
  return [plan, direct, (probe) => (plan ?? direct)?.pin(probe)];
}
