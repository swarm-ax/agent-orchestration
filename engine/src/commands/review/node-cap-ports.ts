// #617 B7a P5: real RoundPorts / DecideHooks / CapHooks wiring --cap, --resolves (#1117), and linked port.
import { randomUUID } from "node:crypto";

import { createCorrectionPorts, inputGit, nodeCapHooks } from "./node-cap-hooks.ts";
import * as st from "./node-cap-step.ts";
import { precheckUpdate, updateHooks } from "./node-cap-update.ts";
import * as lk from "./node-linked-port.ts";
import * as rev from "./node-round-adapters.ts";
import * as h from "./node-round-helpers.ts";
import {
  checkoutGit,
  decorateLocal,
  portedLocalRef,
  reviewLine,
  type Gate,
} from "./node-round-io.ts";
import {
  nodeRecordPorts,
  nodeRoundPorts,
  runNodeRecord,
  type NodeRoundOptions,
} from "./node-round-ports.ts";
import { validateLandArgs } from "./round-land.ts";

export { deferralReason } from "./node-round-helpers.ts";
export { expandAvailable } from "./caller-view.ts";

export { withArchiveMemo } from "./entry-e1.ts";
// The CLI adapter takes the lock budget from here, to stay within its import limit.
export {
  metered,
  reviewsLockBudget,
  ReviewsLockTimeoutError,
  type LockMeter,
} from "./reviews-lock.ts";
export { blocksPostRecord, ReviewShortRefHold, reviewShortRefHold } from "./review-short-ref.ts";

export {
  evaluateNodeCapRecovery,
  evaluateNodeCapReplacement,
  nodeCapHistory,
  patchHold,
} from "./node-cap-step.ts";
export interface NodeCapRoundOptions extends NodeRoundOptions {
  readonly linkedIssues?: readonly string[];
  readonly conflictConfined?: boolean;
}
type Opts = NodeCapRoundOptions;
type RI = rev.RecordInput;
type SSet = ReadonlySet<string>;
const DEFER_CAP = "dirty,forge_state,brief,text_only".split(",");
const resList = (r: rev.Row) => (Array.isArray(r.resolves) ? (r.resolves as string[]) : []);
const emptyRetry: rev.Retry = () => "";

export function deferCapFlags(a: rev.Row, admitted = false): void {
  h.deferKey(a);
  if (h.isStr(a.available)) h.checkInlineAvailable(a.available);
  if (a.land === true && validateLandArgs(a) !== undefined) return;
  for (const k of DEFER_CAP) {
    if (
      k === "dirty" &&
      admitted &&
      !h.isSet(a.selection) &&
      // Python resolves prior-round advisories and the implementer rung for escalation.
      (a.self_review === true || a.result === "clean") &&
      !h.isSet(a.merge_from) &&
      resList(a).length === 0 &&
      a.cap !== true &&
      a.close_and_redesign !== true &&
      a.land !== true
    )
      continue;
    if (h.isSet(a[k])) h.defer(`${k} is not ported`);
  }
  if (a.land === true && a.merge_from !== undefined && a.merge_from !== null)
    h.defer("--merge-from with --land is not ported");
}

function precheckDecide(
  t: rev.CapTurn,
  seen: rev.CapHistory,
  o: Opts,
  aliases: st.CapIo["al"],
  checks: Pick<rev.DecideHooks, "patchHold" | "pinRange">,
): void {
  const ref = rev.recordedRef(seen.rounds, seen.decision, t.ref);
  if (typeof ref !== "string") return h.defer("the recorded ref is not a string");
  if (
    !rev.truthy(seen.decision) &&
    o.admission === undefined &&
    portedLocalRef(t.a.ref, ref) === undefined
  )
    h.defer("non-local ref_identity needs Python");
  if (rev.truthy(seen.decision)) rev.inheritedRef(seen.decision);
  if (rev.truthy(t.a.close_and_redesign)) return;
  const { decision: d, final: f } = seen;
  if (f.cap_decision === "land" && h.isStr(t.a.head) && t.a.head !== f.head) {
    const b = rev.truthy(t.a.base) ? t.a.base : f.base;
    if (checks.patchHold(ref, f, b, t.a.head) === undefined)
      st.checkQueryAuthors(t, ref, f, aliases, o.admission);
  }
  if (rev.correctionEnabled(t.options)) return;
  const pin = !rev.truthy(d) && t.options.on_cap === "final-review";
  const hasR = rev.truthy(t.a.base) || rev.truthy(t.a.head);
  if (pin || (d.decision === "final-review" && !rev.truthy(d.worker_run) && !rev.truthy(f) && hasR))
    checks.pinRange(ref, d);
}

const sameFn = (a?: h.Admission) => (a ? (r: rev.Row, ok: boolean) => a.isSame(r, ok) : undefined);

export function nodeCapDecideHooks(t: rev.CapTurn, o: Opts): rev.DecideHooks {
  const hc = { a: t.a, root: t.root, repo: t.repo, env: o.env, conf: o.conflictConfined };
  const io = st.capIo(t, o.cwd, o.env, o.admission);
  // Snapshot preparation is speculative. Only the validated attempt can report history.
  const [adm, same] = [o.admission, sameFn(o.admission)];
  const shadowLines: string[] = [];
  const reportHistory = () => shadowLines.splice(0).forEach((l) => t.out.print(l));
  const shadowMatch =
    adm &&
    ((r: rev.Row, ok: boolean, rd: string) =>
      adm.shadowMatch(r, ok, rd, (l) => void shadowLines.push(l)));
  const correction = createCorrectionPorts({
    a: t.a,
    root: t.root,
    repo: t.repo,
    path: t.path,
    now: t.now,
    aliases: io.al,
    assets: t.assets,
    env: o.env,
    cwd: o.cwd,
    shadowMatch,
  });
  let pin: ReturnType<typeof st.pinRange> | undefined;
  let patch: { value: string | undefined } | undefined;
  const checks: Pick<rev.DecideHooks, "patchHold" | "pinRange"> = {
    patchHold: (ref, fin, b, hd) =>
      (patch ??= { value: st.capQueryHold(hc, ref, fin, b, hd) }).value,
    pinRange: (ref, dec) => (pin ??= st.pinRange(t, ref, dec, o.env, o.admission)),
  };
  let staged: (() => void) | undefined;
  let closed: { row: rev.Row; rounds: readonly rev.Row[] } | undefined;
  return {
    lock: (work) => {
      const out = st.runCapLock(t, io, o, () => {
        staged = undefined;
        closed = undefined;
        pin = undefined;
        patch = undefined;
        shadowLines.length = 0;
        o.admission?.resetShadow();
        io.check();
        try {
          const answer = work();
          return () => {
            reportHistory();
            staged?.();
            return answer;
          };
        } catch (error) {
          if (error instanceof h.Defer || h.deferralReason(error) !== undefined) throw error;
          return () => {
            reportHistory();
            throw error;
          };
        }
      });
      const hit = closed;
      if (hit !== undefined) {
        const { row, rounds } = hit;
        const repo = h.isStr(row.repo) ? row.repo : t.repo;
        const prRef = h.isStr(row.ref) ? row.ref : t.ref;
        const lin = rev.roundLineage(o.env, () => Date.now(), o.warn ?? (() => undefined), {
          ledgerPath: t.path,
          cwd: o.cwd,
        })(t.root);
        const note = rev.closeForRedesign({ repo, prRef, row, rows: [...rounds, row] }, lin.close);
        if (note !== undefined) lin.warn(note);
      }
      return out;
    },
    refreshScope: () => undefined,
    history: () => {
      const seen = st.nodeCapHistory(t.path, t.repo, t.ref, io.al, shadowMatch);
      precheckDecide(t, seen, o, io.al, checks);
      return seen;
    },
    correctionPolicy: correction.correctionPolicy,
    observeDecision: () => undefined,
    ...checks,
    updatedRangeAction: correction.updatedRangeAction,
    replayCycle: correction.replayCycle,
    projectCap: correction.projectCap,
    rangeImplementer: correction.rangeImplementer,
    redesignRounds: (ref) => st.nodeCapHistory(t.path, t.repo, ref, io.al, same).rounds,
    cycleId: () => randomUUID().replaceAll("-", ""),
    append: (row, ready) => {
      reviewLine(decorateLocal(row, t.a.ref, o.admission?.identity, o.admission?.differences()), {
        host: "dry",
        key: "0".repeat(32),
        version: h.installedVersion(),
      });
      staged = () => io.append(row, ready);
      if (rev.closingRow(row))
        closed = { row, rounds: st.nodeCapHistory(t.path, t.repo, t.ref, io.al, same).rounds };
    },
  };
}

function precheckHistory(hc: st.HoldCtx, inp: RI, o: Opts): rev.CapHistory | undefined {
  try {
    return st.nodeCapHistory(inp.path, hc.repo, inp.record.ref, inp.aliases, sameFn(o.admission));
  } catch (error) {
    if (error instanceof rev.PyValueError) return undefined;
    throw error;
  }
}

function precheckRecord(hc: st.HoldCtx, inp: RI, o: Opts): void {
  const r = inp.record;
  const seen = precheckHistory(hc, inp, o);
  if (seen === undefined) return;
  const idx = seen.rounds.findIndex((x) => rev.sameRun(x.run_id, r.run_id));
  const prev = idx < 0 ? undefined : seen.rounds[idx];
  if (prev === undefined) {
    // Versioned cycles expose their verdict only during replay. Their reservation
    // already pins its range, so admission must run against that range first.
    const cycle = rev.truthy(seen.decision.cap_v1) || rev.correctionEnabled(inp.options);
    const pinned = cycle ? seen.decision : seen.final;
    if (
      (cycle || seen.final.cap_decision === "land") &&
      rev.truthy(pinned) &&
      r.base !== pinned.base
    )
      precheckUpdate(inp, hc.a.ref, r.ref, hc.repo, sameFn(o.admission));
    if (h.isStr(r.ref) && !o.admission?.identity && portedLocalRef(hc.a.ref, r.ref) === undefined)
      h.defer("non-local ref_identity needs Python");
  }
  const [explicit, merged, issues] = [resList(r), { ...prev, ...r }, o.linkedIssues ?? []];
  const ranged =
    inp.rebaseFrom !== undefined ||
    inp.mergeFrom !== undefined ||
    ["scope", "old_base", "old_head"].some((k) => Object.hasOwn(merged, k));
  if (explicit.length > 0 && issues.length > 0 && !ranged)
    lk.checkLinkedRound(inp, merged, explicit, issues, emptyRetry, {
      pair: lk.buildLinkedPair(hc.a, hc.root, inputGit(hc.root, hc.env), inp),
    });
}

export function capFlow(
  hc: st.HoldCtx,
  inp: RI,
  retry: rev.Retry,
  names: SSet,
  assets: h.RoundAssets,
  cwd: string,
  shadowMatch?: (row: rev.Row, admitted: boolean, reader: string) => boolean,
): rev.CapHooks {
  const key = (l: unknown) => rev.capRefKey(l) ?? null;
  const ar = {
    strict: true,
    roles: ["implementer", "orchestrator"],
    key,
    ...(shadowMatch ? { shadowMatch } : {}),
  };
  const ctx = {
    ...hc,
    shadowMatch,
    path: inp.path,
    aliases: inp.aliases,
    now: inp.now,
    assets,
    cwd,
    ...(inp.target ? { initialTarget: inp.target } : {}),
  };
  const capRuns = () => h.reviewAuthorRuns(inp.path, inp.record.ref, names, inp.aliases, ar);
  const update = updateHooks(ctx, String(inp.record.ref), capRuns);
  return {
    ...nodeCapHooks(hc.a, hc.root, hc.repo, inp, hc.env, retry, assets, cwd, shadowMatch),
    capCommand: (r, rp) => st.capCmd(hc.a, r, rp, hc.root),
    capAction: (r, rp, opts) => {
      const cmd = st.capCmd(hc.a, r, rp, hc.a.repo_dir);
      return opts.on_cap === "ask"
        ? `run ${cmd}, then report it to the user with the evidence`
        : `run ${cmd}`;
    },
    checkCapRebase: (row, fin, rounds) =>
      st.checkCapRebase(hc, row, fin, rounds, update.updatedRangeAction),
    ...update,
    capRuns,
  };
}

/** Real `RoundPorts<Gate>` with P5 `--cap`, `--resolves` / `#1117`, and linked-issue support. */
export function nodeRoundCapPorts(a: rev.Row, o: Opts): rev.RoundPorts<Gate> {
  const base = nodeRoundPorts(a, o, (args) => deferCapFlags(args, o.admission !== undefined));
  return {
    ...base,
    cap: (turn) => rev.capTurn(turn, nodeCapDecideHooks(turn, o)),
    record: (inp, ctx) => {
      const repo = h.isStr(inp.record.repo) ? inp.record.repo : "";
      const hc = { a, root: ctx.repoDir, repo, env: o.env, conf: o.conflictConfined };
      const names = new Set<string>([repo]);
      const track = (xs: Iterable<string>) => [...xs].map((n) => (names.add(n), n));
      const p = {
        ...o,
        a,
        repoDir: ctx.repoDir,
        repo,
        assets: ctx.assets,
        retry: ctx.retry,
        catalog: base.catalog,
      };
      const br = nodeRecordPorts(inp, { ...p, heldPrint: ctx.print });
      const evidence: rev.TailHooks["evidence"] = (eff, t, v) => {
        const [ex, issues] = [resList(t.record), o.linkedIssues ?? []];
        if (ex.length === 0 || issues.length === 0) return br.tail.evidence(eff, t, v);
        const ev = lk.buildLinkedEvidence({
          ...hc,
          inp,
          eff,
          turn: t,
          names,
          assets: ctx.assets,
          catalog: base.catalog,
          git: () => checkoutGit({ cwd: ctx.repoDir, env: o.env }),
          batchGit: inputGit(ctx.repoDir, o.env),
          shadowMatch: br.shadowMatch,
        });
        return lk.checkLinkedRound(inp, eff, ex, issues, ctx.retry, ev, names);
      };
      const cap = {
        ...capFlow(hc, inp, ctx.retry, names, ctx.assets, o.cwd, br.shadowMatch),
        unresolvedSlot: br.cap.unresolvedSlot,
      };
      return runNodeRecord(inp, {
        ...br,
        preflight: (lines, current) => {
          br.preflight?.(lines, current);
          precheckRecord(hc, inp, o);
        },
        checkoutIdentity: (id) => track(br.checkoutIdentity(id)),
        refRows: (ns) => (track(ns), track(br.refRows(ns))),
        cap: ctx.lineageStart === undefined ? cap : { ...cap, lineageStart: ctx.lineageStart },
        tail: { ...br.tail, evidence },
      });
    },
  };
}
