// B7a P8a reporting & projection (`project_landing`, `checked_reviews`, `land_one_call`).
import { isAscii, isPrintable } from "../../commands-dispatch/pycompat.ts";
import { pythonRegex as rx } from "../../parity/regex.ts";
import { truthy } from "../review/projection.ts";
import { Defer, pySplit } from "../review/report-text.ts";
import * as ld from "./entry.ts";
import { LandingSettled } from "./forge/admission.ts";

type Emit = (line: string) => void;
type Ns = Record<string, unknown>;
type Strs = readonly string[];
type AdvList = readonly (AdvisoryProducer | null | undefined)[];
export type LandingAction = "hold" | "done" | "land";
export type DecisionProjection = Record<"pendingObligations" | "evidenceUsed", Strs> & {
  readonly reviewState: string;
  readonly typedNextAction: LandingAction;
  readonly permission: boolean;
  readonly attempt: string | null;
  readonly exitCode: number;
};
export type AdvisoryProducer = (d: DecisionProjection) => string | Strs | null | undefined;
export type CheckedReviewsGate = {
  landingDecision?: DecisionProjection | null | undefined;
  protocolReminder?: AdvisoryProducer | null | undefined;
  deferReminder: (producer: AdvisoryProducer, prefix?: string) => void;
};
type Fix = (a: ld.LandArgs, h: string) => string;
export type OneCallReportPorts = { readonly out: Emit; readonly reviewFix: Fix };

export const REMINDER_UNAVAILABLE = "reminder unavailable; retry on the next run";
const P = String.raw`(?:'[^']*'|[^\s;|&<>]+)`;
const SECRET = rx(
  String.raw`\b(?:(?:token|secret|password)\s*[=:]|(?:gh[pousr]_|github_pat_|sk-|AKIA)\w{8,})`,
  "i",
);
const GIT_STEP = rx(
  String.raw`^\d+\. git -C ${P} (?=(?:range-diff|diff|(?:--no-replace-objects )?show)(?: |$))`,
);
const PLAN_STEP = rx(String.raw`^\d+\. orch\.py (?:--harness \S+ )?land-check --plan(?: |$)`);
const PLAN_FLAG = rx(
  String.raw` --(?:adapter|forge-state|write-receipt|receipt|attestation) ${P}(?= |$)`,
  "g",
);
const ORCH_FLAG = rx(String.raw` --(?:repo|repo-dir|ledger|assets|catalog) (?:'[^']*'|\S+)`, "g");
const RAW_PATH = rx(String.raw`(?:^|[\s='"(])(?:/|~/|[A-Za-z]:\\)`);
const NON_PRINT = rx(String.raw`[\p{C}\p{Zl}\p{Zp}\p{Zs}]`);
const PLAN_OMIT = ["operation", "adapter", "forge_state", "target", "merge_method"];

/** `orch_gate_projection.project_landing(rc, run=None, *, approved=False)`. */
export function projectLanding(
  rc: number,
  run: string | null = null,
  approved = false,
): DecisionProjection {
  const [ok, land] = [rc === 0, rc === 0 && approved];
  const evidenceUsed = land && run !== null && run !== "" ? [run] : [];
  return {
    reviewState: !ok ? "held" : land ? "approved" : "settled",
    pendingObligations: ok ? [] : ["landing"],
    evidenceUsed,
    typedNextAction: !ok ? "hold" : land ? "land" : "done",
    permission: land,
    attempt: land ? run : null,
    exitCode: rc,
  };
}

/** `orch_gate_projection._valid_reminder(line)`. */
export function validReminder(line: unknown): boolean {
  if (typeof line !== "string" || line.trim() === "" || line.includes("action:")) return false;
  const ok = isAscii(line) ? isPrintable(line) : !NON_PRINT.test(line.replaceAll(" ", ""));
  if (!ok || SECRET.test(line) || line.includes("Traceback (most recent call last)")) return false;
  let t = line.replace(GIT_STEP, "");
  if (PLAN_STEP.test(t)) t = t.replaceAll(PLAN_FLAG, "");
  if (t.includes("orch.py ")) t = t.replaceAll(ORCH_FLAG, "");
  return !RAW_PATH.test(t);
}

/** `orch_gate_projection.run_isolated_advisories`. */
export function runIsolatedAdvisories(dec: DecisionProjection, advisories: AdvList): Strs {
  const out: string[] = [];
  for (const fn of advisories) {
    if (fn === null || fn === undefined) continue;
    try {
      const r = fn(dec);
      const batch = Array.isArray(r) ? r : r === null || r === undefined ? [] : [r];
      const ok = batch.filter((x): x is string => typeof x === "string" && validReminder(x));
      if (ok.length !== batch.length) throw new Error("invalid reminder");
      out.push(...ok);
    } catch (err) {
      if (err instanceof Defer) throw err;
      out.push(REMINDER_UNAVAILABLE);
    }
  }
  return out;
}

/** `orch_projection_reporting.reminders`. */
export const formatReminders = (d: DecisionProjection, ps: AdvList, pre = ""): Strs =>
  runIsolatedAdvisories(d, ps).map((l) => (l === REMINDER_UNAVAILABLE ? "advisory: " : pre) + l);

/** `orch_landing_report.checked_reviews`: computes all reminders before emitting, silent on `Defer`. */
export function checkedReviews<G extends CheckedReviewsGate>(
  gate: G,
  out: Emit,
  decide: (e: Emit) => number,
): number {
  const cap: string[] = [];
  const pend: Array<readonly [number, AdvisoryProducer, string]> = [];
  const prev = gate.deferReminder;
  gate.deferReminder = (p, pre = "advisory: ") => void pend.push([cap.length, p, pre]);
  let [off, deferred, flushed] = [0, false, false];
  try {
    const rc = decide((l) => void cap.push(l));
    const cur = gate.landingDecision ?? null;
    const dec = cur !== null && rc === cur.exitCode ? cur : projectLanding(rc);
    const lines = [...formatReminders(dec, [gate.protocolReminder], "advisory: ")];
    for (const [pos, p, pre] of pend) {
      lines.push(...cap.slice(off, pos), ...formatReminders(dec, [p], pre));
      off = pos;
    }
    lines.push(...cap.slice(off));
    flushed = true;
    lines.forEach(out);
    return dec.exitCode;
  } catch (err) {
    if (err instanceof Defer) deferred = true;
    throw err;
  } finally {
    gate.deferReminder = prev;
    if (!deferred && !flushed) cap.slice(off).forEach(out);
  }
}

function oneCallRetry(
  w: Ns,
  local: Ns,
  manual: boolean,
  rc: number,
  raw: string,
  reviewFix: Fix,
): readonly [string, string] {
  let [det, retry] = [raw, ld.optStr(w, "_landing_recovery") ?? ""];
  const obs = w["_observed_landing"];
  if (Array.isArray(obs) && obs.length === 2 && !det.startsWith("removed from the merge queue")) {
    const [st, head] = [String(obs[0]), String(obs[1])];
    if (retry === "" && w["head"] === head) retry = reviewFix(w, head);
    det = `${st} head ${head} could not be confirmed against the reviewed range; ${det}`;
  }
  if (manual) {
    retry = ld.landCheckCommand(w, [], ["operation", "target"]);
    if (rc === 0) {
      if (typeof local["_manual_land"] === "string" && local["_manual_land"] !== "")
        retry = pySplit(local["_manual_land"]).join(" ");
      det = "no live forge adapter; use the repository landing process after local preflight";
    }
  }
  if (retry === "") {
    const at = det.indexOf("; rerun with ");
    if (det.startsWith("live review range ") && at >= 0)
      [det, retry] = [det.slice(0, at), det.slice(at + 13)];
    else if (det.startsWith("use the PR ref") && truthy(w["target"]))
      retry = ld.landCheckCommand(w, ["--ref", String(w["target"])], ["ref"]);
    else retry = ld.landCheckCommand(w, ["--plan"], PLAN_OMIT);
  }
  return [pySplit(det).join(" ").replaceAll("; action:", ", action:"), retry];
}

function preserveOneCallOutput(rc: number, lines: readonly string[]): boolean {
  const last = lines.at(-1) ?? "";
  if (rc === 1) return last.startsWith("action: ") && lines.at(-2)?.startsWith("error: ") === true;
  if (rc === 0) return last === "queued" || last === "merged";
  return rc === 3 && last.includes("preferences.review.repo_transfers");
}

/** `orch_landing_report.land_one_call`: buffers output & args so `Defer` leaves zero side effects. */
export function landOneCall<R extends OneCallReportPorts>(
  a: Ns,
  ports: R,
  check: (a: Ns, emit: Emit) => number,
): number {
  const work: Ns = { ...a, _landing_recovery: null, _observed_landing: null };
  const ref = ld.optStr(work, "ref");
  const item = !ld.given(work, "target") && ref !== undefined ? ld.parseForgeItem(ref) : undefined;
  if (item !== undefined) work["target"] = `${item.repo}#${item.itemId}`;
  const manual = !["adapter", "forge_state", "clear_followup"].some((k) => ld.given(work, k));
  const lines: string[] = [];
  const local: Ns = manual ? { ...work, operation: null, target: null } : work;
  let rc: number;
  try {
    rc = check(local, (l) => void lines.push(l));
  } catch (err) {
    if (!(err instanceof LandingSettled)) throw err;
    lines.push(err.message);
    rc = 0;
  }
  Object.assign(a, work);
  if (preserveOneCallOutput(rc, lines)) return (lines.forEach(ports.out), rc);
  const pop = lines.pop() ?? "landing preflight failed";
  const s = pop.startsWith("action: ") ? pop.slice(8) : pop;
  lines.forEach(ports.out);
  const raw = s.startsWith("hold landing; ") ? s.slice(14) : s;
  const [det, retry] = oneCallRetry(work, local, manual, rc, raw, ports.reviewFix);
  return (ports.out(`held: ${det}; action: ${retry}`), 3);
}

export { withRefShadow } from "./ref-shadow.ts";
