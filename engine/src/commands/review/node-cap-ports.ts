// #617 B7a P5: real RoundPorts / DecideHooks / CapHooks wiring --cap, --resolves (#1117), and linked port.
import { randomUUID } from "node:crypto";

import { portedRef } from "../ledger/attempt.ts";
import { nodeRecordPorts, nodeRoundPorts, type NodeRoundOptions } from "./entry-p4c.ts";
import * as rev from "./entry.ts";
import { nodeCapHooks } from "./node-cap-hooks.ts";
import * as st from "./node-cap-step.ts";
import * as lk from "./node-linked-port.ts";
import * as h from "./node-round-helpers.ts";
import type { Gate } from "./node-round-io.ts";

export {
  evaluateNodeCapRecovery,
  evaluateNodeCapReplacement,
  nodeCapHistory,
} from "./node-cap-step.ts";
export interface NodeCapRoundOptions extends NodeRoundOptions {
  readonly linkedIssues?: readonly string[];
  readonly conflictConfined?: boolean;
}
type Opts = NodeCapRoundOptions;
const DEFER_CAP = "adjudicate,dirty,idempotency_key,forge_state,brief,text_only".split(",");
const once = (): never => h.defer("post_cap_fix_review=once is not ported");
const asOpts = (o: rev.Row) => o as unknown as rev.ReviewOptions;
const resList = (r: rev.Row) => (Array.isArray(r.resolves) ? (r.resolves as string[]) : []);

function deferCapFlags(a: rev.Row): void {
  for (const k of DEFER_CAP) if (h.isSet(a[k])) h.defer(`${k} is not ported`);
  if (a.merge_from !== undefined && a.merge_from !== null) h.defer("--merge-from is not ported");
  if (a.land === true) h.defer("--land is not ported");
}

function precheckDecide(t: rev.CapTurn, hc: st.HoldCtx, io: st.CapIo): void {
  if (rev.correctionEnabled(t.options)) once();
  io.check();
  const seen = st.nodeCapHistory(t.path, t.repo, t.ref, io.al);
  const ref = rev.recordedRef(seen.rounds, seen.decision, t.ref);
  if (typeof ref !== "string") return h.defer("the recorded ref is not a string");
  if (!rev.truthy(seen.decision) && !portedRef(ref)) h.defer("non-local ref_identity needs Python");
  if (rev.truthy(seen.decision)) rev.inheritedRef(seen.decision);
  if (rev.truthy(t.a.close_and_redesign)) return;
  const { decision: d, final: f } = seen;
  if (f.cap_decision === "land" && h.isStr(t.a.head) && t.a.head !== f.head) {
    const b = rev.truthy(t.a.base) ? t.a.base : f.base;
    if (st.patchHold(hc, ref, f, b, t.a.head) === undefined)
      h.defer("updated_range_action is not ported");
  }
  const pin = !rev.truthy(d) && t.options.on_cap === "final-review";
  const hasR = rev.truthy(t.a.base) || rev.truthy(t.a.head);
  if (pin || (d.decision === "final-review" && !rev.truthy(d.worker_run) && !rev.truthy(f) && hasR))
    st.pinRange(t, ref, d, hc.env);
}

export function nodeCapDecideHooks(t: rev.CapTurn, o: Opts): rev.DecideHooks {
  const hc = { a: t.a, root: t.root, repo: t.repo, env: o.env, conf: o.conflictConfined };
  const io = st.capIo(t, o.cwd, o.env);
  return {
    lock: (w) => (precheckDecide(t, hc, io), st.runCapLock(t.path, io.realpath, w)),
    refreshScope: () => undefined,
    history: () => st.nodeCapHistory(t.path, t.repo, t.ref, io.al),
    correctionPolicy: (x) => x,
    observeDecision: () => undefined,
    patchHold: (ref, fin, b, hd) => st.patchHold(hc, ref, fin, b, hd),
    updatedRangeAction: () => h.defer("updated_range_action is not ported"),
    replayCycle: once,
    projectCap: once,
    rangeImplementer: once,
    pinRange: (ref, dec) => st.pinRange(t, ref, dec, o.env),
    redesignRounds: (ref) => st.nodeCapHistory(t.path, t.repo, ref, io.al).rounds,
    cycleId: () => randomUUID().replaceAll("-", ""),
    append: io.append,
  };
}

function checkLinked(
  inp: rev.RecordInput,
  repo: string,
  row: rev.Row,
  runs: readonly string[],
  o: Opts,
  retry: rev.Retry,
  names?: ReadonlySet<string>,
) {
  const [prRef, linkedIssues] = [String(inp.record.ref), o.linkedIssues ?? []];
  const { path, aliases } = inp;
  const linked = lk.readLinkedIssueRows({ path, repo, prRef, linkedIssues, aliases, names });
  const options = asOpts(inp.options);
  return lk.validateLinkedResolutions({ turn: { ref: prRef, row }, runs, linked, options, retry });
}

function precheckRecord(hc: st.HoldCtx, inp: rev.RecordInput, o: Opts): void {
  if (rev.correctionEnabled(inp.options)) once();
  const seen = st.nodeCapHistory(inp.path, hc.repo, inp.record.ref, inp.aliases);
  const idx = seen.rounds.findIndex((r) => rev.sameRun(r.run_id, inp.record.run_id));
  const prev = idx < 0 ? undefined : seen.rounds[idx];
  const ref = String(inp.record.ref);
  if (prev === undefined && h.isStr(inp.record.ref) && !portedRef(inp.record.ref))
    h.defer("non-local ref_identity needs Python");
  if (prev === undefined && seen.final.cap_decision === "land")
    if (st.patchHold(hc, ref, seen.final, inp.record.base, inp.record.head) === undefined)
      h.defer("selected_review is not ported");
  const ex = resList(inp.record);
  if (ex.length === 0) return;
  const eff = { ...prev, ...inp.record };
  if ((o.linkedIssues?.length ?? 0) > 0) checkLinked(inp, hc.repo, eff, ex, o, () => "");
  else {
    const [n, options, rows] = [
      idx < 0 ? seen.rounds.length + 1 : idx + 1,
      asOpts(inp.options),
      seen.rounds,
    ];
    h.validateReviewEvidence({ effective: eff, n, rows, explicit: ex, options, retry: () => "" });
  }
}

function capFlow(
  hc: st.HoldCtx,
  inp: rev.RecordInput,
  retry: rev.Retry,
  names: ReadonlySet<string>,
): rev.CapHooks {
  const key = (l: unknown) => rev.capRefKey(l) ?? null;
  const ar = { strict: true, roles: ["implementer", "orchestrator"], key };
  return {
    ...nodeCapHooks(hc.a, hc.root, hc.repo, inp, hc.env, retry),
    capCommand: (r, rp) => st.capCmd(hc.a, r, rp, hc.root),
    capAction: (r, rp, opts) => {
      const cmd = st.capCmd(hc.a, r, rp, hc.a.repo_dir);
      return opts.on_cap === "ask"
        ? `run ${cmd}, then report it to the user with the evidence`
        : `run ${cmd}`;
    },
    history: () => st.nodeCapHistory(inp.path, hc.repo, inp.record.ref, inp.aliases),
    checkCapRebase: (row, fin) =>
      st.patchHold(hc, String(row.ref), fin, row.base, row.head) ??
      `run ${st.capCmd(hc.a, row.ref, row.repo, hc.root, "--close-and-redesign")}`,
    capRuns: () => h.reviewAuthorRuns(inp.path, inp.record.ref, names, inp.aliases, ar),
  };
}

/** Real `RoundPorts<Gate>` with P5 `--cap`, `--resolves` / `#1117`, and linked-issue support. */
export function nodeRoundCapPorts(a: rev.Row, o: Opts): rev.RoundPorts<Gate> {
  const base = nodeRoundPorts(a, o);
  return {
    ...base,
    compatibility: (root) => (deferCapFlags(a), rev.compatibility(root)),
    cap: (turn) => rev.capTurn(turn, nodeCapDecideHooks(turn, o)),
    record: (inp, ctx) => {
      const repo = h.isStr(inp.record.repo) ? inp.record.repo : "";
      const hc = { a, root: ctx.repoDir, repo, env: o.env, conf: o.conflictConfined };
      precheckRecord(hc, inp, o);
      const names = new Set<string>([repo]);
      const track = (xs: Iterable<string>) => [...xs].map((n) => (names.add(n), n));
      const p = { a, repoDir: ctx.repoDir, repo, assets: ctx.assets, ...o, retry: ctx.retry };
      const br = nodeRecordPorts(inp, p);
      const evidence: rev.TailHooks["evidence"] = (eff, t, v) => {
        const ex = resList(t.record);
        return ex.length > 0 && (o.linkedIssues?.length ?? 0) > 0
          ? checkLinked(inp, repo, eff, ex, o, ctx.retry, names)
          : br.tail.evidence(eff, t, v);
      };
      return rev.recordReview(inp, {
        ...br,
        checkoutIdentity: (id) => track(br.checkoutIdentity(id)),
        refRows: (ns) => (track(ns), track(br.refRows(ns))),
        cap: capFlow(hc, inp, ctx.retry, names),
        redesignRounds: () => st.nodeCapHistory(inp.path, repo, inp.record.ref, inp.aliases).rounds,
        tail: { ...br.tail, evidence },
      });
    },
  };
}
