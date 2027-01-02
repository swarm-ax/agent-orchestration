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
type Settle = Readonly<{
  hold: (reason: string, action: string, rec?: boolean) => number;
  reset: () => void;
  onTimeout: (() => void) | undefined;
  retry: () => string;
}>;
type BasePorts = Pick<ReceiptRequest, "locks" | "realpath" | "checkDeadline"> & {
  readonly stage: NonNullable<ReceiptRequest["output"]>["stage"];
  readonly deadline: () => number | undefined;
  readonly realpathOf: (path: string) => string;
};
type DirectPorts = BasePorts &
  Pick<ReceiptRequest, "current" | "inputs" | "finalInputs"> & {
    readonly entries: () => readonly Entry[];
    readonly bindOwnChain: (match: ((row: Readonly<Row>) => boolean) | undefined) => void;
  };
export type DirectSession = Readonly<{
  pin: (probe: () => void) => void;
  invalidated: () => boolean;
  retrying: () => boolean;
  reloading: () => void;
  append: (
    w: (p: string, r: Row, k: readonly string[], key?: string) => void,
    s: boolean,
  ) => (p: string, r: Row, k: readonly string[]) => void;
  check: (mk: (o: Out) => MR, o: Out, e: Env, cwd: string) => MR;
  publish: (target: string, bytes: string, validateEffect: () => void) => void;
  settle: (s: Settle, decide: () => number) => number;
}>;
class ReceiptChanged extends Defer {}
class DirectChurn extends Defer {}
const ENVELOPE: ReadonlySet<string> = new Set(["host_id", "idempotency_key", "skill_version"]);
const CHECK_ENV: readonly string[] = ["PATH", "LANG", "TMPDIR", "TEMP", "TMP"];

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
  const ks = Object.keys(a);
  return (
    ks.length === Object.keys(b).length &&
    ks.every((k) => Object.hasOwn(b, k) && sameValue(a[k], b[k]))
  );
}
function matchesAppended(candidate: unknown, expected: Row, key: string | undefined): boolean {
  const obj = asRecord(candidate);
  if (!obj || (key !== undefined && obj["idempotency_key"] !== key)) return false;
  const stripped: Row = {};
  for (const [k, v] of Object.entries(obj))
    if (!ENVELOPE.has(k) || Object.hasOwn(expected, k)) stripped[k] = v;
  return sameValue(stripped, expected);
}
const unwrapLockTimeout = (err: unknown): unknown =>
  err instanceof Defer && err.cause instanceof ReviewsLockTimeoutError ? err.cause : err;
function settled(s: Settle, raw: unknown): number {
  s.reset();
  const [err, expired] = [unwrapLockTimeout(raw), ld.HOLD + "wait-checks budget expired"];
  if (err instanceof ReviewsLockTimeoutError) {
    s.onTimeout?.();
    const busy = `${ld.HOLD}wait for the orch process holding ${err.path}, then rerun; the lock stayed busy`;
    const [r, msg] = err.deadlineExpired ? ["checks-pending", expired] : ["review-ledger", busy];
    return s.hold(r, msg, false);
  }
  if (err instanceof f.PyTimeoutError || err instanceof ld.LandingTimeout)
    return s.hold("checks-pending", expired);
  if (err instanceof f.PyValueError) {
    const r = err instanceof f.PendingRequiredChecks ? "checks-pending" : "receipt-or-forge";
    return s.hold(r, `${ld.HOLD}${err.message}; rerun ${s.retry()}`);
  }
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
export function clearDecisionKeys(a: Row): void {
  const keys =
    "_revalidated_chain_state _landing_recovery _last_hold_reason _landing_evidence_revision";
  for (const k of keys.split(" ")) delete a[k];
}
export function directSession(
  a: ld.LandArgs,
  ledger: string,
  ports: DirectPorts,
): DirectSession | undefined {
  if (!ld.given(a, "write_receipt") || ld.named(a, "plan_ref")) return undefined;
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
    append: (write, seal) => (path, row, keys) => {
      const [real, prev] = [ports.realpathOf(path), appended];
      const hit = ([, e]: Entry) => prev !== undefined && matchesAppended(e, prev.row, prev.key);
      if (prev && prev.realpath === real && sameValue(row, prev.row) && ports.entries().some(hit))
        return;
      const key = seal ? randomUUID().replaceAll("-", "") : undefined;
      write(path, row, keys, key);
      const next = { realpath: real, row: { ...row }, ...(key === undefined ? {} : { key }) };
      ports.bindOwnChain((c) => matchesAppended(c, next.row, next.key));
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
          else throw unwrapLockTimeout(error);
        }
      }
    },
  };
}
type SessionPorts = BasePorts & {
  readonly inputs: (final?: boolean) => void;
  readonly snap: {
    readonly advanceIfUnaffected: (current: unknown) => boolean;
    readonly revision: () => number;
    readonly entries: () => readonly Entry[] | undefined;
    readonly setOwnChain: DirectPorts["bindOwnChain"];
  };
};
export function receiptSessions(
  a: ld.LandArgs,
  ledger: string,
  ports: SessionPorts,
): readonly [PlanSession | undefined, DirectSession | undefined, (probe: () => void) => void] {
  const { inputs, snap, ...rest } = ports;
  const finalInputs = () => inputs(true);
  const shared = { ...rest, current: () => snap.advanceIfUnaffected(snap.revision()), finalInputs };
  const plan = planSession(a, { ...shared, inputs: () => inputs(false) });
  const entries = () => snap.entries() ?? [];
  const dPorts = { ...shared, inputs: finalInputs, entries, bindOwnChain: snap.setOwnChain };
  const direct = directSession(a, ledger, dPorts);
  return [plan, direct, (probe) => (plan ?? direct)?.pin(probe)];
}
