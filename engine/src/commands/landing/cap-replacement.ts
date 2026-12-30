// B7a P7b (#1894): single-projection cross-family final-review replacement (cases 1-13).
// Rollout flag DEFAULT_EMIT_REPLACEMENT stays false until P10 cutover so Python cap_v1 readers are safe.
// Silent Defer on unsupported shapes runs before any lock, write, or output.
import { isMap, type Row } from "../review/projection.ts";
import { isCommitSha } from "../review/refs.ts";
import { Defer, isAscii } from "../review/report-text.ts";
import {
  REVIEW_CAP_BLOCKING_CLASSES as BLOCK_C,
  REVIEW_FINDING_CLASSES as FIND_C,
  REVIEW_RESULTS as RES_C,
} from "../review/report.ts";
import { runKey } from "../shared/run-id.ts";
import { capOrch, has, readUnexecuted, type CapRange, type CapTarget } from "./cap-recovery.ts";
import { landCheckCommand, orchCommand } from "./command.ts";

/** Case 13 rollout gate: off until TypeScript owns land-check (P10 / cutover). */
export const DEFAULT_EMIT_REPLACEMENT = false;
export type WorkerState = "live" | "ended" | "failed" | "unknown";
type TermS = "closed" | "range-moved" | "satisfied" | "family-unknown" | "initial-pending";
type LiveS = "fallback-open" | "replacement-bound-live" | "replacement-bound-ended";
type S = TermS | LiveS | "replacement-unexecuted";
type E = "dc" | "dr" | "dx" | "rc" | "rb" | "ru" | "rx";
type O = "bind" | "rebind" | "replay" | "land" | "close" | "hold-unexecuted" | "reject";
const R = "reject" as const;
const REJ = { dc: R, dr: R, dx: R, rc: R, rb: R, ru: R, rx: R } as const;
const ROK = { ...REJ, rc: "land", rb: "close", ru: "hold-unexecuted" } as const;
/** Exhaustive state x event transition table per docs/agents/state-machines.md. */
export const SLOT_TRANSITIONS = {
  closed: { ...REJ },
  "range-moved": { ...REJ },
  satisfied: { ...REJ },
  "family-unknown": { ...REJ },
  "initial-pending": { ...REJ },
  "fallback-open": { ...REJ, dc: "bind" },
  "replacement-bound-live": { ...ROK, dr: "replay" },
  "replacement-bound-ended": { ...ROK, dc: "rebind", dr: "replay" },
  "replacement-unexecuted": { ...ROK },
} as const satisfies Record<S, Record<E, O>>;

type Fam = (m: unknown) => string | undefined;
type Stat = (w: string) => WorkerState;
type Strs = readonly string[];
type OptS = string | undefined;
type Mode = "bind" | "rebind" | "replay";
type BindOpt = { selection?: OptS; replacesWorkerRun?: OptS };
type Bind = CapRange & BindOpt & { cycle: string; workerRun: string };
type CtxOpt = { resolveFamily: Fam; emitReplacement?: boolean | undefined };
export type ReplacementContext = CapTarget & CtxOpt;
type Ctx = ReplacementContext;
type RSet = ReadonlySet<string> | undefined;
type ClaimA = { selection: string; workerRun: string; now: string; authorRuns?: RSet };
type Claim = ClaimA & { reviewerModel: unknown; implementerModel: unknown; recordedRuns?: RSet };
type Hist = { caps: readonly Row[]; rounds: readonly Row[] };
type Next = { code: string; action: string; nextCommand: string };
type Rej = { kind: "rejected" } & Next;
type SlotOpt = { cycle: OptS; active: Bind | undefined; finalRound: Row | undefined };
type SlotCore = { state: S; unexecuted: Strs; obligationOpen: boolean };
export type SlotProjection = CapRange & SlotOpt & SlotCore;
type P = SlotProjection;
type RecB = { kind: "recorded"; capDecision: "land" | "close-and-redesign" };
type Rec = RecB & { row: Row; nextState: S; action: OptS };
type HeldB = { kind: "held-unexecuted"; unexecuted: Strs; row: Row };
type HeldU = Next & HeldB & { nextState: "replacement-unexecuted" };
type Bound = { kind: "bound"; mode: Mode; row: Row | undefined; nextState: S };
export type DispatchDecision = Bound | Rej;
export type RoundDecision = Rec | HeldU | Rej;
type LHold = { kind: "route-cap-update" | "hold" } & Next;
export type LandingDecision = { kind: "allow"; clearsPendingVerification: true } | LHold;

const str = (v: unknown) => (typeof v === "string" && v !== "" ? v : undefined);
const inList = (xs: Strs, v: unknown): v is string => typeof v === "string" && xs.includes(v);
const sameId = (a: unknown, b: unknown) => has(runKey(a)) && runKey(a) === runKey(b);
const isFull = (r: Row) =>
  r.dirty === false && (r.delta_from ?? "") === "" && (r.scope ?? "") === "";
const ascii = (v: unknown, k: string) => {
  if (typeof v !== "string" || !isAscii(v)) throw new Defer(`bad ${k}`);
  return v;
};
const badFc = ([k, v]: [string, unknown]) =>
  !inList(FIND_C, k) || typeof v !== "number" || !Number.isInteger(v) || v < 1;
function checkVerdict(r: Row): [boolean, boolean] {
  const rs = r.result;
  if (!inList(RES_C, rs)) throw new Defer("unsupported round result");
  const fc = r.finding_classes;
  if (fc !== undefined && fc !== null && (!isMap(fc) || Object.entries(fc).some(badFc)))
    throw new Defer("unsupported finding_classes");
  const ks = isMap(fc) ? Object.keys(fc) : [];
  const blk = rs === "regression" || rs === "design-gap" || ks.some((k) => inList(BLOCK_C, k));
  return [blk, rs !== "clean" && !blk && ks.length === 0];
}
function parseBind(r: Row): Bind | undefined {
  const [cycle, base, head] = [str(r.cycle) ?? str(r.ts), str(r.base), str(r.head)];
  const workerRun = runKey(r.worker_run);
  if (!has(cycle) || !has(base) || !has(head) || !has(workerRun)) return undefined;
  if (!isCommitSha(base) || !isCommitSha(head)) return undefined;
  const [selection, replacesWorkerRun] = [str(r.selection), runKey(r.replaces_worker_run)];
  return { cycle, base, head, workerRun, selection, replacesWorkerRun };
}
const sel = (c: Ctx, b: string, h: string) =>
  `${capOrch(c, "select", `--role reviewer --final-review --base ${b} --head ${h}`, "--repo")} --available "$CROSS_FAMILY_OFFERS" --risk "$REVIEW_RISK"`;
const rnd = (c: Ctx, b: string, h: string, w: string) =>
  `${capOrch(c, "review-round", `--base ${b} --head ${h} --run-id ${w}`)} --from-report "$REVIEW_REPORT" --evidence "$REVIEW_EVIDENCE"`;
const cls = (c: Ctx) => capOrch(c, "review-round", "--cap --close-and-redesign");
const chk = (c: Ctx) => orchCommand(c.a, "check", [], ["assets", "catalog"]);
function mk(code: string, m: string, nextCommand: string): Next {
  return { code, action: `${m} ${nextCommand}`, nextCommand };
}
const rej = (code: string, m: string, c: string): Rej => ({ kind: "rejected", ...mk(code, m, c) });
function rec(d: "land" | "close-and-redesign", row: Row, nextState: S, action?: string): Rec {
  return { kind: "recorded", capDecision: d, row, nextState, action };
}

function finState(fin: Row, hasRep: boolean, open: boolean, rf: Fam): [S, Strs] {
  if (!isFull(fin)) throw new Defer("malformed final round shape");
  const [block, unclass] = checkVerdict(fin);
  if (block || unclass) throw new Defer("incomplete final round verdict");
  const [unex, im, rv] = [readUnexecuted(fin), rf(fin.implementer) ?? "", rf(fin.model) ?? ""];
  const d = fin.cap_decision;
  if (d !== "land" && (unex.length === 0 || d !== undefined)) throw new Defer("bad cap_decision");
  if (im === "" || rv === "") return ["family-unknown", unex];
  if (unex.length > 0 && hasRep) return ["replacement-unexecuted", unex];
  return [unex.length === 0 && (im !== rv || !open) ? "satisfied" : "fallback-open", unex];
}

type SlotIn = Hist &
  CapRange & { obligationOpen: boolean; resolveFamily: Fam; workerStatus?: Stat | undefined };
/** Single shared projection (#911) used by select, dispatch-check, review-round, and land-check. */
export function projectCapSlot(i: SlotIn): P {
  const { caps, rounds, base, head, obligationOpen: open, resolveFamily: rf, workerStatus: ws } = i;
  if (!isCommitSha(base) || !isCommitSha(head)) throw new Defer("cap replacement needs full SHAs");
  const mkP = (state: S, active?: Bind, finalRound?: Row, unexecuted: Strs = []): P => {
    const h = { state, cycle: active?.cycle, base, head, active };
    return { ...h, finalRound, unexecuted, obligationOpen: open };
  };
  if (caps.some((r) => r.decision === "close-and-redesign")) return mkP("closed");
  const tail = caps.at(-1);
  if (!has(tail) || tail.decision !== "final-review") throw new Defer("unsupported cap history");
  const last = parseBind(tail);
  if (!has(last)) throw new Defer("malformed trailing review-cap row");
  if (last.base !== base || last.head !== head) return mkP("range-moved", last);
  const onR = (r: Row) => r.base === base && r.head === head && sameId(r.run_id, last.workerRun);
  const fin = rounds.filter(onR).at(-1);
  if (!has(fin)) {
    if (!has(last.replacesWorkerRun)) return mkP("initial-pending", last);
    const ended = ws?.(last.workerRun) === "ended" || ws?.(last.workerRun) === "failed";
    return mkP(ended ? "replacement-bound-ended" : "replacement-bound-live", last);
  }
  if (fin.cap_decision === "close-and-redesign") return mkP("closed", last, fin);
  const [s, unex] = finState(fin, has(last.replacesWorkerRun), open, rf);
  return mkP(s, last, fin, unex);
}

function stateNext(p: P, c: Ctx, land: boolean): Next {
  const { state: s, base: b, head: h, active: a, unexecuted: u } = p;
  const r0 = has(a) ? rnd(c, b, h, a.workerRun) : "";
  if (s === "closed") return mk("close-and-redesign", "terminal; run", cls(c));
  if (s === "satisfied") return mk("already-satisfied", "satisfied; run", landCheckCommand(c.a));
  if (s === "range-moved") {
    const cap = capOrch(c, "review-round", `--cap --base ${b} --head ${h}`);
    return mk("range-moved", "moved; run", cap);
  }
  if (s === "family-unknown") return mk("unknown-family", "fix catalog.local.yaml; run", chk(c));
  if (s === "initial-pending" && has(a)) return mk("final-review-pending", "record final:", r0);
  if (s === "replacement-unexecuted" && has(a))
    return mk("replacement-verification-pending", `UNEXECUTED (${u.join(", ")}); run`, r0);
  if (s === "replacement-bound-live" && has(a)) {
    if (land) return mk("replacement-review-pending", "record review:", r0);
    const s0 = has(a.selection) ? [`--selection=${a.selection}`] : [];
    const dc = capOrch(c, "dispatch-check", "--final-review", "--repo-name", [
      ...s0,
      `--worker-run=${a.workerRun}`,
    ]);
    return mk("active-binding", "active binding; rerun", dc);
  }
  return mk("cross-family-replacement-needed", "cross-family required; run", sel(c, b, h));
}

function dispEv(p: P, cl: Claim, rf: Fam, selId: string, wr: string): [E, string, string] {
  const [im, rv] = [rf(cl.implementerModel) ?? "", rf(cl.reviewerModel) ?? ""];
  const sameW = has(p.active) && sameId(wr, p.active.workerRun) && p.active.selection === selId;
  const bound = p.state === "replacement-bound-live" || p.state === "replacement-bound-ended";
  return [bound && sameW ? "dr" : im === "" || rv === "" || rv === im ? "dx" : "dc", im, rv];
}

/** Plans a `dispatch-check --final-review` replacement claim on the projected slot. */
export function planReplacementDispatch(p: P, cl: Claim, c: Ctx): DispatchDecision {
  for (const v of [c.ref, c.repo, c.root]) ascii(v, "ctx");
  const [selection, wr] = [ascii(cl.selection, "selection"), runKey(ascii(cl.workerRun, "worker"))];
  if (!has(wr)) throw new Defer("invalid worker_run key");
  const [ev, im, rv] = dispEv(p, cl, c.resolveFamily, selection, wr);
  const out = SLOT_TRANSITIONS[p.state][ev];
  if (out === "replay")
    return { kind: "bound", mode: "replay", row: undefined, nextState: p.state };
  if (out === "reject") {
    if (im === "" || rv === "") return rej("unknown-family", "catalog.local.yaml; run", chk(c));
    const n = stateNext(p, c, false);
    return { kind: "rejected", ...n, code: rv === im ? "same-family" : n.code };
  }
  const { active: a, base: b, head: h } = p;
  const used = cl.authorRuns?.has(wr) === true || cl.recordedRuns?.has(wr) === true;
  if (!has(a) || sameId(wr, a.workerRun) || used)
    return rej("non-fresh-worker", "fresh worker:", sel(c, b, h));
  if ((c.emitReplacement ?? DEFAULT_EMIT_REPLACEMENT) !== true)
    return rej("rollout-disabled", "off until P10:", landCheckCommand(c.a));
  const r1 = { event: "review-cap", repo: c.repo, ref: c.ref, decision: "final-review" };
  const r2 = { cycle: a.cycle, base: b, head: h, selection, worker_run: wr };
  const row: Row = { ...r1, ...r2, replaces_worker_run: a.workerRun, exact_run: true, ts: cl.now };
  const mode = out === "rebind" ? "rebind" : "bind";
  return { kind: "bound", mode, row, nextState: "replacement-bound-live" };
}

type LockIn = CapRange & { obligationOpen: boolean; claim: Claim; ctx: Ctx };
type LP0 = { lock: <T>(w: () => T) => T; readHistory: () => Hist };
type LockPorts = LP0 & { append: (r: Row) => void; workerStatus?: Stat | undefined };
/** Case 10: serializes concurrent replacement claims under the review lock. */
export function claimReplacementLocked(i: LockIn, ports: LockPorts): DispatchDecision {
  const plan = () => {
    const hist = ports.readHistory();
    const raw = [...hist.caps.map((r) => r.worker_run), ...hist.rounds.map((r) => r.run_id)];
    const seen = new Set(i.claim.recordedRuns);
    for (const k of raw.map(runKey).filter(has)) seen.add(k);
    const s0 = { ...hist, ...i, resolveFamily: i.ctx.resolveFamily };
    const p = projectCapSlot({ ...s0, workerStatus: ports.workerStatus });
    return planReplacementDispatch(p, { ...i.claim, recordedRuns: seen }, i.ctx);
  };
  // Reject unsupported inputs before lock creation. Only the locked snapshot can authorize an append.
  plan();
  return ports.lock(() => {
    const d = plan();
    if (d.kind === "bound" && has(d.row)) ports.append(d.row);
    return d;
  });
}

function rndEv(p: P, row: Row, rf: Fam, unex: Strs): [E, string, boolean] {
  const [block, unclass] = checkVerdict(row);
  const bad = !isFull(row) || row.base !== p.base || row.head !== p.head;
  const [im, rv] = [rf(row.implementer) ?? "", rf(row.model) ?? ""];
  const okW = has(p.active) && sameId(row.run_id, p.active.workerRun);
  const unk = im === "" || rv === "";
  if (!okW || bad || unk || rv === im || unclass)
    return ["rx", okW && bad ? "shape" : okW && unclass ? "unclass" : "", unk];
  return [block ? "rb" : unex.length > 0 ? "ru" : "rc", "", false];
}

const UNCLASS_MSG =
  "classify the final review findings using --finding-class and rerun with the same --run-id:";
/** Plans recording a cross-family replacement `review-round` on the projected slot. */
export function planReplacementRound(p: P, row: Row, c: Ctx): RoundDecision {
  for (const v of [c.ref, c.repo, c.root]) ascii(v, "ctx");
  const unex = readUnexecuted(row);
  const [ev, why, unk] = rndEv(p, row, c.resolveFamily, unex);
  const out = SLOT_TRANSITIONS[p.state][ev];
  const { active: a, base: b, head: h } = p;
  if (out === "reject") {
    if (why !== "" && has(a)) {
      const [u, c0] = [why === "unclass", rnd(c, b, h, a.workerRun)];
      const cd = u ? "unclassified-findings" : "round-invalid-shape";
      return rej(cd, u ? UNCLASS_MSG : "clean:", c0);
    }
    const n = stateNext(p, c, false);
    return { kind: "rejected", ...n, code: unk ? "unknown-family" : n.code };
  }
  const bRow = { ...row, cap_cycle: a?.cycle, cap_selection: a?.selection ?? null };
  if (out === "close") {
    const cr = { ...bRow, cap_decision: "close-and-redesign" };
    return rec("close-and-redesign", cr, "closed", `run ${cls(c)}`);
  }
  if (out === "hold-unexecuted" && has(a)) {
    const [c0, m] = [rnd(c, b, h, a.workerRun), `hold UNEXECUTED (${unex.join(", ")}); run`];
    const n = mk("replacement-verification-pending", m, c0);
    const h0 = { kind: "held-unexecuted" as const, unexecuted: unex, row: bRow };
    return { ...h0, nextState: "replacement-unexecuted", ...n };
  }
  return rec("land", { ...bRow, cap_decision: "land" }, "satisfied");
}

/** Evaluates `land-check` against the shared replacement projection (Case 9 & convergence). */
export function evaluateReplacementLanding(p: P, c: Ctx): LandingDecision {
  if (p.state === "satisfied") return { kind: "allow", clearsPendingVerification: true };
  const n = stateNext(p, c, true);
  return { kind: p.state === "range-moved" ? "route-cap-update" : "hold", ...n };
}
