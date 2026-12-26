// #617 B7a P5: real RoundPorts / DecideHooks / CapHooks wiring --cap, --resolves (#1117), and linked port.
import { randomUUID } from "node:crypto";

import { nodeCapHooks } from "./node-cap-hooks.ts";
import * as st from "./node-cap-step.ts";
import * as lk from "./node-linked-port.ts";
import * as rev from "./node-round-adapters.ts";
import * as h from "./node-round-helpers.ts";
import { decorateLocal, forge, portedLocalRef, reviewLine, type Gate } from "./node-round-io.ts";
import {
  nodeRecordPorts,
  nodeRoundPorts,
  runNodeRecord,
  type NodeRoundOptions,
} from "./node-round-ports.ts";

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
type RI = rev.RecordInput;
type Strs = readonly string[];
type SSet = ReadonlySet<string>;
const DEFER_CAP =
  "adjudicate,dirty,idempotency_key,forge_state,brief,text_only,delta_from,rebase_from".split(",");
const once = (): never => h.defer("post_cap_fix_review=once is not ported");
const asOpts = (o: rev.Row) => o as unknown as rev.ReviewOptions;
const resList = (r: rev.Row) => (Array.isArray(r.resolves) ? (r.resolves as string[]) : []);
const emptyRetry: rev.Retry = () => "";

export function deferCapFlags(a: rev.Row): void {
  for (const k of DEFER_CAP) if (h.isSet(a[k])) h.defer(`${k} is not ported`);
  if (a.merge_from !== undefined && a.merge_from !== null) h.defer("--merge-from is not ported");
  if (a.land === true) h.defer("--land is not ported");
}

function precheckDecide(t: rev.CapTurn, hc: st.HoldCtx, io: st.CapIo, o: Opts): void {
  if (rev.correctionEnabled(t.options)) once();
  io.check();
  const seen = st.nodeCapHistory(t.path, t.repo, t.ref, io.al);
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
    if (st.patchHold(hc, ref, f, b, t.a.head) === undefined) h.defer("updated_range_action");
  }
  const pin = !rev.truthy(d) && t.options.on_cap === "final-review";
  const hasR = rev.truthy(t.a.base) || rev.truthy(t.a.head);
  if (pin || (d.decision === "final-review" && !rev.truthy(d.worker_run) && !rev.truthy(f) && hasR))
    st.pinRange(t, ref, d, hc.env, o.admission);
}

export function nodeCapDecideHooks(t: rev.CapTurn, o: Opts): rev.DecideHooks {
  const hc = { a: t.a, root: t.root, repo: t.repo, env: o.env, conf: o.conflictConfined };
  const io = st.capIo(t, o.cwd, o.env, o.admission);
  let dry = false;
  let pin: ReturnType<typeof st.pinRange> | undefined;
  let patch: { value: string | undefined } | undefined;
  const closed: { row: rev.Row; rounds: readonly rev.Row[] }[] = [];
  const runDry = <T>(w: () => T) => {
    dry = true;
    try {
      w();
    } catch (e) {
      if (e instanceof h.Defer || h.deferralReason(e) !== undefined) throw e;
    } finally {
      dry = false;
    }
  };
  const checkLine = (r: rev.Row) =>
    void reviewLine(decorateLocal(r, t.a.ref, o.admission?.identity), {
      host: "dry",
      key: "0".repeat(32),
      version: h.installedVersion(),
    });
  return {
    lock: (w) => {
      precheckDecide(t, hc, io, o);
      runDry(w);
      closed.length = 0;
      let out;
      try {
        out = st.runCapLock(t.path, io.rp, () => {
          o.admission?.verify();
          return w();
        });
      } catch (error) {
        if (error instanceof h.Changed) throw error;
        const why = error instanceof h.Defer ? error.message : h.deferralReason(error);
        if (why !== undefined) {
          throw new forge.PyValueError(
            `review ledger state changed under lock (${why}); inspect ${t.path} and rerun review-round`,
          );
        }
        throw error;
      }
      const hit = closed[0];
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
    history: () => st.nodeCapHistory(t.path, t.repo, t.ref, io.al),
    correctionPolicy: (x) => x,
    observeDecision: () => undefined,
    patchHold: (ref, fin, b, hd) => (patch ??= { value: st.patchHold(hc, ref, fin, b, hd) }).value,
    updatedRangeAction: () => h.defer("updated_range_action is not ported"),
    replayCycle: once,
    projectCap: once,
    rangeImplementer: once,
    pinRange: (ref, dec) => (pin ??= st.pinRange(t, ref, dec, o.env, o.admission)),
    redesignRounds: (ref) => st.nodeCapHistory(t.path, t.repo, ref, io.al).rounds,
    cycleId: () => randomUUID().replaceAll("-", ""),
    append: (row, ready) => {
      if (dry) return checkLine(row);
      io.append(row, ready);
      if (rev.closingRow(row))
        closed.push({ row, rounds: st.nodeCapHistory(t.path, t.repo, t.ref, io.al).rounds });
    },
  };
}

function checkLinked(i: RI, row: rev.Row, runs: Strs, o: Opts, ry: rev.Retry, names?: SSet) {
  const repo = h.isStr(i.record.repo) ? i.record.repo : "";
  const [prRef, linkedIssues, { path, aliases }] = [String(i.record.ref), o.linkedIssues ?? [], i];
  const linked = lk.readLinkedIssueRows({ path, repo, prRef, linkedIssues, aliases, names });
  const options = asOpts(i.options);
  return lk.validateLinkedResolutions({
    turn: { ref: prRef, row },
    runs,
    linked,
    options,
    retry: ry,
  });
}

function precheckPatch(r: rev.Row, seen: rev.CapHistory, opts: rev.ReviewOptions): void {
  if (r.event !== "review-round" || rev.truthy(seen.decision)) return;
  if (r.dirty !== false || !rev.truthy(r.base) || !rev.truthy(r.head)) return;
  const p = seen.rounds.findLast((x) => !rev.truthy(x.cap_decision));
  const key = p !== undefined && (rev.truthy(p.patch_id) || rev.truthy(p.budget_key));
  if (!key || !rev.truthy(p.base) || !rev.truthy(p.head)) return;
  let capped = false;
  try {
    capped = rev.ordinaryBudget(seen.rounds, { ...opts }).capped;
  } catch {
    return;
  }
  if (!capped) h.defer("patch version comparison");
}

function precheckRecord(hc: st.HoldCtx, inp: RI, o: Opts): void {
  const r = inp.record;
  if (rev.correctionEnabled(inp.options)) once();
  if (h.isSet(inp.rebaseFrom) || h.isSet(r.delta_from)) h.defer("delta/rebase is not ported");
  const seen = st.nodeCapHistory(inp.path, hc.repo, r.ref, inp.aliases);
  const idx = seen.rounds.findIndex((x) => rev.sameRun(x.run_id, r.run_id));
  const [prev, options, ref] = [
    idx < 0 ? undefined : seen.rounds[idx],
    asOpts(inp.options),
    String(r.ref),
  ];
  if (prev !== undefined && rev.truthy(prev.cap_cycle)) once();
  if (prev === undefined) {
    if (h.isStr(r.ref) && !o.admission?.identity && portedLocalRef(hc.a.ref, r.ref) === undefined)
      h.defer("non-local ref_identity needs Python");
    precheckPatch(r, seen, options);
    const fin = seen.final;
    if (fin.cap_decision === "land" && st.patchHold(hc, ref, fin, r.base, r.head) === undefined)
      h.defer("selected_review is not ported");
  }
  const [effective, explicit, rows] = [{ ...prev, ...r }, resList(r), seen.rounds];
  const n = idx < 0 ? rows.length + 1 : idx + 1;
  if (explicit.length > 0 && (o.linkedIssues?.length ?? 0) > 0)
    checkLinked(inp, effective, explicit, o, emptyRetry);
  else h.validateReviewEvidence({ effective, n, rows, explicit, options, retry: emptyRetry });
}

function capFlow(hc: st.HoldCtx, inp: RI, retry: rev.Retry, names: SSet): rev.CapHooks {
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
          ? checkLinked(inp, eff, ex, o, ctx.retry, names)
          : br.tail.evidence(eff, t, v);
      };
      const cap = capFlow(hc, inp, ctx.retry, names);
      return runNodeRecord(inp, {
        ...br,
        checkoutIdentity: (id) => track(br.checkoutIdentity(id)),
        refRows: (ns) => (track(ns), track(br.refRows(ns))),
        cap: ctx.lineageStart === undefined ? cap : { ...cap, lineageStart: ctx.lineageStart },
        redesignRounds: () => st.nodeCapHistory(inp.path, repo, inp.record.ref, inp.aliases).rounds,
        tail: { ...br.tail, evidence },
      });
    },
  };
}
