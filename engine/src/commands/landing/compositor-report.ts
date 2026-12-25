// B7a P8a reporting & projection (`project_landing`, `checked_reviews`, `land_one_call`).
import { isAscii, isPrintable } from "../../commands-dispatch/pycompat.ts";
import { pythonRegex } from "../../parity/regex.ts";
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
export type OneCallReportPorts = {
  readonly out: Emit;
  readonly reviewFix: (a: ld.LandArgs, h: string) => string;
};

export const REMINDER_UNAVAILABLE = "reminder unavailable; retry on the next run";
const P = String.raw`(?:'[^']*'|[^\s;|&<>]+)`;
const SECRET = pythonRegex(
  String.raw`\b(?:(?:token|secret|password)\s*[=:]|(?:gh[pousr]_|github_pat_|sk-|AKIA)\w{8,})`,
  "i",
);
const GIT_STEP = pythonRegex(
  String.raw`^\d+\. git -C ${P} (?=(?:range-diff|diff|(?:--no-replace-objects )?show)(?: |\$))`,
);
const PLAN_STEP = pythonRegex(
  String.raw`^\d+\. orch\.py (?:--harness \S+ )?land-check --plan(?: |\$)`,
);
const PLAN_FLAG = pythonRegex(
  String.raw` --(?:adapter|forge-state|write-receipt|receipt|attestation) ${P}(?= |$)`,
  "g",
);
const ORCH_FLAG = pythonRegex(
  String.raw` --(?:repo|repo-dir|ledger|assets|catalog) (?:'[^']*'|\S+)`,
  "g",
);
const RAW_PATH = pythonRegex(String.raw`(?:^|[\s='"(])(?:/|~/|[A-Za-z]:\\)`);
const NON_PRINT = pythonRegex(String.raw`[\p{C}\p{Zl}\p{Zp}\p{Zs}]`);
const PLAN_OMIT = ["operation", "adapter", "forge_state", "target", "merge_method"];

/** `orch_gate_projection.project_landing(rc, run=None, *, approved=False)`. */
export function projectLanding(
  rc: number,
  run: string | null = null,
  approved = false,
): DecisionProjection {
  const [ok, land] = [rc === 0, rc === 0 && approved];
  const hasRun = run !== null && run !== "";
  const [pendingObligations, evidenceUsed] = [ok ? [] : ["landing"], land && hasRun ? [run] : []];
  const typedNextAction: LandingAction = !ok ? "hold" : land ? "land" : "done";
  const [reviewState, attempt] = [!ok ? "held" : land ? "approved" : "settled", land ? run : null];
  return {
    reviewState,
    pendingObligations,
    evidenceUsed,
    typedNextAction,
    permission: land,
    attempt,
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

/** `orch_landing_report.checked_reviews`: keeps reminders before the action, silent on `Defer`. */
export function checkedReviews<G extends CheckedReviewsGate>(
  gate: G,
  out: Emit,
  decide: (e: Emit) => number,
): number {
  const cap: string[] = [];
  const pend: Array<readonly [number, AdvisoryProducer, string]> = [];
  const prev = gate.deferReminder;
  gate.deferReminder = (p, pre = "advisory: ") => void pend.push([cap.length, p, pre]);
  let [off, deferred] = [0, false];
  try {
    const rc = decide((l) => void cap.push(l));
    const cur = gate.landingDecision ?? null;
    const dec = cur !== null && rc === cur.exitCode ? cur : projectLanding(rc);
    formatReminders(dec, [gate.protocolReminder], "advisory: ").forEach(out);
    for (const [pos, p, pre] of pend) {
      cap.slice(off, pos).forEach(out);
      off = pos;
      formatReminders(dec, [p], pre).forEach(out);
    }
    return dec.exitCode;
  } catch (err) {
    if (err instanceof Defer) deferred = true;
    throw err;
  } finally {
    gate.deferReminder = prev;
    if (!deferred) cap.slice(off).forEach(out);
  }
}

function oneCallRetry(
  w: Ns,
  local: Ns,
  manual: boolean,
  rc: number,
  raw: string,
  ports: OneCallReportPorts,
): readonly [string, string] {
  let [det, retry] = [raw, ld.optStr(w, "_landing_recovery") ?? ""];
  const obs = w["_observed_landing"];
  if (Array.isArray(obs) && obs.length === 2 && !det.startsWith("removed from the merge queue")) {
    const [st, head] = [String(obs[0]), String(obs[1])];
    if (retry === "" && w["head"] === head) retry = ports.reviewFix(w, head);
    det = `${st} head ${head} could not be confirmed against the reviewed range; ${det}`;
  }
  if (manual) {
    retry = ld.landCheckCommand(w, [], ["operation", "target"]);
    if (rc === 0) {
      const land = local["_manual_land"];
      if (typeof land === "string" && land !== "") retry = pySplit(land).join(" ");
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

/** `orch_landing_report.land_one_call`: buffers output & args so `Defer` leaves zero side effects. */
export function landOneCall(
  a: Ns,
  ports: OneCallReportPorts,
  check: (a: Ns, emit: Emit) => number,
): number {
  const work: Ns = { ...a, _landing_recovery: null, _observed_landing: null };
  const ref = ld.optStr(work, "ref");
  const item = !ld.given(work, "target") && ref !== undefined ? ld.parseForgeItem(ref) : undefined;
  if (item !== undefined) work["target"] = `${item.repo}#${item.itemId}`;
  const manual = !(
    ld.given(work, "adapter") ||
    ld.given(work, "forge_state") ||
    ld.given(work, "clear_followup")
  );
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
  const last = lines.at(-1);
  if (
    last !== undefined &&
    (((last === "queued" || last === "merged") && rc === 0) ||
      (rc === 3 && last.includes("preferences.review.repo_transfers")))
  )
    return (lines.forEach(ports.out), rc);
  const pop = lines.pop();
  const s =
    pop === undefined
      ? "landing preflight failed"
      : pop.startsWith("action: ")
        ? pop.slice(8)
        : pop;
  lines.forEach(ports.out);
  const [det, retry] = oneCallRetry(
    work,
    local,
    manual,
    rc,
    s.startsWith("hold landing; ") ? s.slice(14) : s,
    ports,
  );
  return (ports.out(`held: ${det}; action: ${retry}`), 3);
}
