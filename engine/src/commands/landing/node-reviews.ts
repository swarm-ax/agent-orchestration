// B7a P9b: P6b review-evidence, P7a review-approval, and P8b approved-landing adapters (#617).
import { loadCatalog, type Catalog } from "../../reviewer-selection/entry.ts";
import * as rev from "../review/entry.ts";
import { defer } from "../review/node-round-helpers.ts";
import * as p6b from "./entry-p6b.ts";
import * as p7a from "./entry-p7a.ts";
import * as p8b from "./entry-p8b.ts";
import * as p9a from "./entry-p9a.ts";
import * as ld from "./entry.ts";
import * as f from "./forge/entry.ts";
import { authorRuns, receiptFor, ledgerRefKey, scopeRows } from "./review-authors.ts";
export { governanceSnapshot, watchInputs } from "./governance.ts";

type Row = rev.Row;
type Emit = (l: string) => void;
type Ns = Record<string, unknown>;
type JO = ld.JsonObject;
type Str = string | null;
type Cap = readonly [Str, ld.FinalRange | null];
type CS = p8b.ChainState;
type LP = ld.LandingPolicy;
type G = rev.Git;
type Env = p9a.Env;
type Assets = p7a.ApprovalPolicy["assets"];
export type RevEv = Extract<p6b.LandingReviewEvidenceResult, { kind: "evidence" }>["evidence"];
export type RevApp = Exclude<p7a.Approved, p7a.Stop>;
const UN = ["scope", "old_base", "old_head", "delta_from", "candidate_sha256"];
const UN2 = [...UN, "candidate_manifest_sha256", "unexecuted", "resolves"];
const SCOPE = new Set<unknown>(["implementation", "select", "scope"]);
const AUTH_EV = new Set<unknown>("select implementation complete self-review".split(" "));
const LEG_EV = new Set<unknown>([...AUTH_EV, "review-round", "review-cap"]);
const FU0 = { exposed: [], holdHours: 24, allFollowups: [], followups: [], hold: null };
const nowOf = (d: Date) => ({ ms: d.getTime(), offsetMinutes: -d.getTimezoneOffset() });
const chainOf = (ev: RevEv) => (Object.keys(ev.chain).length > 0 ? ev.chain : null);
const loadCat = (p: PreSlice) => loadCatalog(rev.catalogFile(p.catalogPath), p.assetsPath);
const hasFu = (as: Assets, u = as.get("followups")) =>
  u !== undefined && u !== null && (!Array.isArray(u) || u.length > 0);
const g = (m: unknown, k: string): unknown => (m instanceof Map ? m.get(k) : undefined);
const chainAdv = (m: Assets) => g(g(g(m, "preferences"), "review"), "chain_plan") === "advisory";
const hasStore = (e?: Env) => ((e ?? process.env)["AO_DAEMON_STATE_STORE"] ?? "").trim() !== "";
const FK = "-pull- -pulls- -pull-requests- -merge-requests- -issues-".split(" ");
const badCh = (c: number) => c <= 32 || c === 35 || c === 46 || c === 47 || c === 58 || c === 95;
function prNum(v: unknown): Str {
  if (typeof v !== "string" || v.length >= 64) return null;
  const [l, s1] = [v.toLowerCase(), v.startsWith("#") ? 1 : 0];
  const t = v.slice(l.length > 3 && l.startsWith("pr") && "-_# ".includes(l.charAt(2)) ? 3 : s1);
  for (let i = 0; i < t.length; i += 1)
    if (t.charCodeAt(i) < 48 || t.charCodeAt(i) > 57) return null;
  let z = 0;
  while (z < t.length - 1 && t.charCodeAt(z) === 48) z += 1;
  return t.length === 0 ? null : t.slice(z);
}
function isPlainRef(v: unknown): boolean {
  if (typeof v !== "string" || v === "" || v === "item" || ledgerRefKey(v) !== v) return false;
  for (let i = 0; i < v.length; i += 1) if (badCh(v.charCodeAt(i))) return false;
  const lo = `-${v.toLowerCase()}`;
  if (v.length >= 64 || lo.startsWith("-pr--")) return false;
  for (const k of FK) if (lo.includes(k)) return false;
  return true;
}
const exactTarget = (a: Ns, r: string) => a["target"] === r && ld.parseForgeItem(r) !== undefined;
const badRef = (a: Ns, r: string) =>
  (!exactTarget(a, r) && prNum(r) === null && !isPlainRef(r)) || (ld.optStr(a, "ref") ?? r) !== r;
export function stopHold(a: Ns, gt: GateLike, s: ld.LandingStop, fb: string, em?: Emit): number {
  if (s.recovery !== undefined) a["_landing_recovery"] = s.recovery;
  if (s.withoutInputs) delete gt.inputs;
  if (s.gate) gt.repo = s.gate.repo;
  if (s.passed) {
    gt.recordPassed();
    if (s.action !== null) em?.(`action: ${s.action}`);
    return s.rc;
  }
  return gt.hold(s.lastReason ?? fb, s.action, s.recorded !== null, em);
}

export type GateLike = {
  repo?: Str;
  inputs?: Ns;
  landingDecision: unknown;
  deferReminder: (fn: () => string | readonly string[] | null, prefix?: string) => void;
  hold: (r: string, act?: Str, rec?: boolean, em?: Emit) => number;
  recordPassed: () => void;
};
export type PreSlice = Record<"repoDir" | "assetsPath" | "catalogPath" | "ledgerPath", string> & {
  closing?: f.ClosingPorts;
  gate: GateLike;
  replay: ld.LandArgs;
  clearing: boolean;
  li: ld.LandingInputs;
  prepared: (ld.Prepared & { saved?: JO | null }) | null;
  landingPreflight: f.LandingPreflight | null;
  decidedAssets: f.DecidedAssets;
  assets: Assets;
  grants: Map<string, f.PyJson>;
  gateInputs: Ns;
};
export type PolSlice = { ledgerPath: string; lp: ld.LandingPolicy; parsed: JO };
export type RC = {
  o: p9a.NodeLandingEnv;
  a: Ns;
  pre: PreSlice;
  pol: PolSlice;
  git: rev.Git;
  exec: NonNullable<p9a.NodeLandingEnv["exec"]>;
  recheck: f.RecheckPorts;
  appendMC: (lp: string, entry: Row, keys: readonly string[]) => void;
  entries?: readonly rev.Entry[];
  chainTracker?: p9a.RevalidatedChainTracker;
};

function matchRange(rc: RC, rows: readonly Row[], allow: boolean) {
  const [bArg, hArg, p] = [ld.optStr(rc.a, "base"), ld.optStr(rc.a, "head"), rc.pol.lp];
  const empty = { inheritedFindings: [] as Row[], lines: [] as string[] };
  if (bArg === undefined || !rev.isCommitSha(bArg.toLowerCase())) return defer("non-full --base");
  const [base, head] = [rev.reviewCommit(rc.git, bArg), rev.reviewCommit(rc.git, hArg ?? "HEAD")];
  if (base === undefined || head === undefined) return defer("unresolvable range");
  if (allow && rows.length === 0) return { reviews: [] as const, head, ...empty };
  const badLeg = (r: Row) => r.ref === p.legacyItem?.ref && (r.base !== base || r.head !== head);
  if (p.legacyItem && rows.some(badLeg))
    throw new ld.LandingError("record a full independent review of the exact landing range");
  const num = rows.map((r, i) => [i + 1, r] as const);
  const exact = num.filter(([, r]) => r.base === base && r.head === head);
  if (exact.length > 0) return { reviews: exact, head, ...empty };
  if (rows.some((r) => r.base === base && r.head !== head)) defer("prior reviewed head");
  const fix = p9a.landingReviewFix(rc.a, rc.pre.repoDir, p.repo, p.ref, base, head);
  const al = `ask the owner to decide whether to map that name to ${p.repo} in preferences.ledger.repo_aliases`;
  const t = ` for ledger repository ${p.repo}; if already recorded under another name, ${al}`;
  const m = `record a full review of ${base}..${head}${p.fixedRepo ? t : ""}`;
  throw new p6b.LandingAdviceError(m, [fix]);
}

function precheckPolicy(a: Ns, pol: LP, git?: G, env?: Env, cl?: boolean) {
  if ((cl !== true && hasStore(env)) || badRef(a, pol.ref)) defer("store-or-ref");
  if (ld.optStr(a, "clear_followup") !== undefined) defer("--clear-followup");
  if ((a["risk"] === "high" || pol.required) && hasFu(pol.approvalAssets)) defer("followups");
  if (pol.signal !== "none" || chainAdv(pol.approvalAssets)) defer("signal-or-advisory");
  const [bArg, hArg] = [ld.optStr(a, "base")?.toLowerCase(), ld.optStr(a, "head")?.toLowerCase()];
  if (bArg === undefined || !rev.isCommitSha(bArg)) return defer("non-full --base");
  if (git !== undefined && rev.reviewCommit(git, bArg) === undefined) defer("unresolvable --base");
  return [bArg, hArg ?? (git !== undefined ? rev.reviewCommit(git, "HEAD") : undefined)] as const;
}

function checkRow(r: Row, ref: string, sC: boolean, b: string, h?: string): void {
  if ((r.event === "review-cap" && sC) || SCOPE.has(r.event)) defer("cap-or-scope");
  if (r.event !== "review-round") return;
  if (r.ref !== ref || !rev.truthy(r.base) || r.dirty !== false) defer("alt-unbound-dirty");
  if (UN2.some((k) => Object.hasOwn(r, k)) || rev.truthy(r.adjudication_ids)) defer("row");
  if (r.base !== b || h === undefined || r.head !== h) defer("cross-range");
}

function skipEntry(r: Row, p: LP): boolean {
  if (r.event === "gate" || r.event === "friction" || r.ref === undefined || r.ref === null)
    return true;
  if (!ld.parseForgeItem(p.ref) || p.repo === null || ld.aliasRepo(r.repo, p.aliases) !== p.repo)
    return false;
  const leg = r.ref === p.legacyItem?.ref && p.trustedNames.has(p.repo) && LEG_EV.has(r.event);
  return leg || (r.ref === p.ref && (r.event === "implementation" || r.event === "select"));
}

function sameRef(r: Row, p: LP, pNum: Str, n: Str, sC: boolean): boolean {
  const eq = r.ref === p.ref || r.ref === p.legacyItem?.ref || sC || (pNum !== null && n === pNum);
  return eq || ledgerRefKey(r.ref) === ledgerRefKey(p.ref);
}

function checkEntry(r: Row, p: LP, pNum: Str, bArg: string, hSha?: string): void {
  if (skipEntry(r, p)) return;
  const [n, sC] = [prNum(r.ref), rev.capRefKey(r.ref) === rev.capRefKey(p.ref)];
  const [ok, same] = [
    r.ref === p.ref || n !== null || isPlainRef(r.ref),
    sameRef(r, p, pNum, n, sC),
  ];
  const repo = ld.aliasRepo(r.repo, p.aliases);
  if (repo === null && (same || !ok)) defer("missing repo");
  if (repo !== null && same && p.fixedRepo && p.repo !== null && repo !== p.repo) defer("repo");
  if (repo === null || !p.names.has(repo)) return;
  if (!ok) defer("complex ref");
  if (same) checkRow(r, p.ref, sC, bArg, hSha);
}

// refRows' checkout-name projection, using the exact entries the decision will see.
export function ledgerNames(entries: readonly rev.Entry[], ref: string, git: G): string[] {
  const rk = ledgerRefKey(ref);
  const candidates = new Map<string, string[]>();
  for (const [, row] of entries) {
    const repo = row.get("repo");
    if (typeof repo !== "string" || ledgerRefKey(row.get("ref")) !== rk) continue;
    for (const key of ["base", "head", "delta_from", "old_base", "old_head"]) {
      const sha = row.get(key);
      if (typeof sha !== "string" || !rev.isCommitSha(sha)) continue;
      const names = candidates.get(sha) ?? [];
      names.push(ld.repoKey(repo));
      candidates.set(sha, names);
    }
  }
  if (!candidates.size) return [];
  const input = Buffer.from([...candidates.keys()].join("\n") + "\n");
  const out = git(["cat-file", "--batch-check=%(objectname) %(objecttype)"], input);
  const names = new Set<string>();
  for (const line of out.stdout.split("\n"))
    if (line.endsWith(" commit"))
      for (const name of candidates.get(line.slice(0, -7)) ?? []) names.add(name);
  return [...names];
}

export function entryCheck(a: Ns, p: LP, git?: G, env?: Env, cl?: boolean): (r: Row) => void {
  const [base, head] = precheckPolicy(a, p, git, env, cl);
  const num = prNum(ld.parseForgeItem(p.ref)?.itemId ?? p.ref);
  const advice = cl === true && ld.parseForgeItem(p.ref) !== undefined;
  return (r) => {
    if (advice) {
      const alt = r.ref !== p.ref && r.ref !== p.legacyItem?.ref;
      const repo = ld.aliasRepo(r.repo, p.aliases);
      const other = r.ref === p.legacyItem?.ref && repo !== null && !p.names.has(repo);
      if (alt && AUTH_EV.has(r.event)) return;
      if (r.event === "review-round" && (alt || other || r.base !== base || r.head !== head))
        return;
    }
    checkEntry(r, p, num, base, head);
  };
}
export function precheckEntries(l: string, a: Ns, p: LP, git?: G, env?: Env, cl?: boolean): void {
  const check = entryCheck(a, p, git, env, cl);
  let entries: readonly rev.Entry[];
  try {
    entries = rev.ledgerEntries(l, { strict: false, validate: true });
  } catch (e) {
    if (e instanceof rev.MalformedRowError) return defer("malformed ledger row");
    throw e;
  }
  for (const [, raw] of entries) check(rev.reviewRow(raw));
}

export const readLedger = (p: string): readonly rev.Entry[] =>
  rev.ledgerEntries(p, { strict: false });
export const defaultClosing = (
  o: p9a.NodeLandingEnv,
  lp: string,
  cwd: string,
  explicit = false,
): f.ClosingPorts => {
  if (!explicit && hasStore(o.env)) defer("state-store");
  const writer = p9a.nodeLineageWriter(o, lp);
  const metrics = f.rangeMetrics({ cwd, env: o.env });
  const recorder = f.mergedLineage({ writer, metrics, nowMs: Date.now });
  const ev = { events: ["review-round"], strict: false };
  return { reviewRows: () => rev.ledgerEntries(lp, ev).map(([, r]) => rev.reviewRow(r)), recorder };
};

function rec(rc: RC, q: { rows: readonly Row[]; fix: boolean }) {
  const isOk = (r: Row) => rev.truthy(r.base) && typeof r.run_id === "string" && r.run_id !== "";
  const rs = q.rows.filter(isOk);
  if (rs[0] === undefined) return [];
  const ids = [...new Set(rs.map((r) => String(r.run_id)))].sort();
  const [a, p, r0] = [{ ...rc.a, cmd: "review-round" }, rc.pol.lp, rs[0]];
  const [base, head, delta] = q.fix ? [r0.base, null, r0.head] : [r0.base, r0.head, null];
  const sp = { repoDir: rc.pre.repoDir, repo: p.repo ?? "", ref: p.ref, base, head, delta };
  return [{ text: rev.reviewFixCommand(a, { ...sp, rebase: null, resolves: ids }) }];
}

export function nodeReviewEvidence(rc: RC, cr: Str, em: Emit): RevEv | number {
  const [{ lp: p, ledgerPath: lp }, pre, { a }] = [rc.pol, rc.pre, rc];
  if (chainAdv(pre.assets) || chainAdv(p.approvalAssets)) defer("chain_plan advisory");
  const opts = p.options as unknown as rev.ReviewOptions;
  let snapshot = rc.entries;
  const entries = (strict = true, validate = p.required) =>
    (snapshot ??= rev.ledgerEntries(lp, { strict, validate }));
  if (p.legacyItem) pre.grants.set("association", ld.fingerprint(p.legacyItem));
  const auth = authorRuns(p, entries);
  const { repoDir, assetsPath: defaultAssets, clearing, prepared, assets, li } = pre;
  const h = { a, repoDir, defaultAssets, itemRef: prepared ? ld.forgeRef(prepared.item) : null };
  const i1 = { ...h, clearing, localTip: li.localTip, capRecovery: cr, prepared };
  const i2 = { ...i1, full: a["full"] === true, policy: { ...p, assets, options: opts } };
  const res = p6b.landingReviewEvidence({
    ...i2,
    ports: {
      readEntries: entries,
      authorRuns: (s, c) => auth(p.ref, s, c),
      authorRunsForRef: auth,
      disqualifiedRuns: (rows, cat) => rev.disqualifiedRuns(rows, cat as () => Catalog),
      classifyResolutions: (rows, au) => {
        const cts = rev.numberedRounds(rows, opts);
        const isA = (r: Row) => typeof r.run_id === "string" && au.has(rev.runKey(r.run_id) ?? "");
        return rows.map((r, i) => ({ ...r, _cap_round: cts[i] ?? 0, _implementer_run: isA(r) }));
      },
      loadCatalog: () => loadCat(pre),
      authorReceipts: () => {
        const receipt = receiptFor(p, entries());
        return (base, head) => {
          try {
            return receipt(base, head);
          } catch (err) {
            if (err instanceof f.PyValueError) throw new ld.LandingError(err.message);
            throw err;
          }
        };
      },
      checkedRangeDiffs: () => defer("range-diff"),
      landingReview: (rows, allow) => {
        if (prepared && (rows.length > 0 || allow)) {
          const check = entryCheck(a, p, rc.git, rc.o.env);
          for (const [, raw] of entries()) check(rev.reviewRow(raw));
        }
        return matchRange(rc, rows, allow);
      },
      verify: { qualifies: () => false, coversGap: () => false, checkoutRef: () => p.ref },
      findings: { rebasedResolutionAction: () => defer("r"), recoveryCommands: (q) => rec(rc, q) },
    },
  });
  pre.gate.inputs = pre.gateInputs = res.gateInputs;
  for (const l of res.lines) em(l);
  return res.kind !== "hold" ? res.evidence : stopHold(a, pre.gate, res.stop, "review", em);
}

export function nodeReviewApproval(rc: RC, ev: RevEv, cr: Str, em: Emit): RevApp | number {
  const [{ lp: p, parsed }, pre, { a }] = [rc.pol, rc.pre, rc];
  const { replay, repoDir, clearing, prepared, gateInputs, assets } = pre;
  const [cat, re] = [(ev.catalog as Catalog | null) ?? null, new Set(ev.rebaseErrors.keys())];
  const evidence = { ...ev, catalog: cat, rebaseErrors: re, chain: chainOf(ev) };
  const policy = { ...p, parsed, assets, now: nowOf(p.now) };
  const i1 = { a, replay, repoDir, clearing, item: prepared?.item ?? null, gateInputs };
  const entries = rc.entries ?? readLedger(rc.pol.ledgerPath);
  const io1 = { loadCatalog: () => loadCat(pre), implementationReceipt: receiptFor(p, entries) };
  const io2: p7a.ApprovalPorts = {
    ...io1,
    scopeRows: () => scopeRows(p, entries),
    ledgerAttempt: () => defer("live"),
    emit: em,
  };
  const out = p7a.landingReviewApproval({ ...i1, policy, evidence, capRecovery: cr }, io2);
  if (!("rc" in out)) return out;
  if (out.recovery !== undefined) a["_landing_recovery"] = out.recovery;
  return pre.gate.hold(out.reason, out.action, true, em);
}

export function nodeApprovedLanding(rc: RC, ev: RevEv, app: RevApp, cap: Cap, em: Emit): number {
  const [{ o, a, pre }, { lp: p, ledgerPath: lp, parsed }] = [rc, rc.pol];
  const [files, clock] = [f.nodeStateFiles(o.cwd), () => p9a.nodeClock(o).monotonic()];
  const { replay, repoDir, clearing, prepared, assets, li, gate } = pre;
  const [chain, badFu] = [chainOf(ev), hasFu(assets) || hasFu(p.approvalAssets)];
  if (clearing || (chain !== null && Object.hasOwn(chain, "__proto__"))) defer("clr-proto");
  const [m, tr] = [chain?.["merges"], rc.chainTracker ?? p9a.createRevalidatedChainState(a)];
  if (m !== undefined && !(Array.isArray(m) && m.every((x) => typeof x === "string"))) defer("m");
  if (a["_revalidate_only"] !== true) delete a["_revalidated_chain_state"];
  const readRev = (v = a["_revalidated_chain_state"]): CS | null =>
    tr.revalidatedChainState() ?? (Array.isArray(v) ? (v as unknown as CS) : null);
  const m0 = { exec: rc.exec, runCheck: f.nodeRunCheck, tree: f.nodeTempTree, clock, out: em };
  const mr = f.mergedResult({ ...m0, env: o.env, cwd: o.cwd, probe: o.probe ?? f.probeGh });
  const p0 = { ...p, parsed, assets, harness: ld.optStr(a, "current_harness") ?? null };
  const policy = { ...p0, ledgerPath: lp, now: nowOf(p.now), targetPolicy: parsed };
  const evidence = { ...ev, catalog: ev.catalog ?? null, chain };
  const preflight = { clearing, prepared, policySource: null };
  const i1 = { a, preflight, policy, evidence, approval: app };
  const i2 = { waivedVerification: pre.gateInputs.waived_verification, capRecovery: cap[0] };
  const inp = { ...i1, ...i2, evidenceRevision: a["_landing_evidence_revision"], capFinal: cap[1] };
  const df = (r: ld.Reminder) => gate.deferReminder(() => r.produce(), r.prefix);
  const mcO = { a, recheckPorts: rc.recheck, ledgerPath: lp };
  const res = p8b.approvedLanding(inp, {
    emit: em,
    defer: df,
    realpath: (x) => files.realpath(f.expandUser(x, o.env)),
    setGrant: (k, d) => void pre.grants.set(k, d),
    setLandingDecision: (d) => void (gate.landingDecision = d),
    setEvidenceRevision: (r) =>
      void (a["_landing_evidence_revision"] = rc.entries ? rc.recheck.revision() : r),
    onRevalidatedChainState: tr.onRevalidatedChainState,
    revalidatedChainState: readRev,
    mergeChain: p9a.nodeMergeChainPorts(o, rc.appendMC, mcO),
    followupInputs: (catalog) => (badFu ? defer("landing followups") : { catalog, ...FU0 }),
    checkTarget: (head, capRecovery, capFinal) => {
      if (li.targetTip === null) return undefined;
      const t1 = { a, replay, repoDir, tip: li.targetTip, localRemote: li.localRemote, head };
      const t2 = { ...t1, queue: p.queue, targetPolicy: parsed, ref: p.ref, assets, git: rc.git };
      const t3 = { ...t2, capRecovery, capFinal, clock, mergedResult: mr, defer: df };
      return ld.checkLandingTarget(t3);
    },
    finishLanding: (c) => {
      const pf = pre.landingPreflight ?? defer("missing landingPreflight");
      const admission = { raw: replay, ledgerRealpath: files.realpath(lp) };
      const fp = p9a.nodeFinishPorts(
        { ...o, out: em },
        c.a,
        pre.decidedAssets,
        rc.recheck,
        pre.closing ?? defaultClosing(o, lp, repoDir),
      );
      const f1 = { repo: c.repo, inputs: c.inputs as JO, evidence: c.evidence as JO };
      const f2 = { ...f1, action: c.action, attestation: c.adapterAttestation, admission };
      return f.finishLanding(fp, c.a, pf, f2);
    },
  });
  const s = res.stop;
  if (res.manualLand !== undefined) a["_manual_land"] = res.manualLand;
  return s.rc === 0 && !s.passed ? 0 : stopHold(a, gate, s, "landing", em);
}
