// Landing review approval and receipt gates: `_landing_receipt` and `_landing_review_approval`.
import * as sel from "../../reviewer-selection/entry.ts";
import { explicitCrossFamily, sameFamilyAllowed } from "../review/cap-update.ts";
import { qualifyingReview, receiptAuthorModel, receiptModel } from "../review/qualifying.ts";
import { Defer, isAscii } from "../review/report-text.ts";
import * as rm from "../review/review-models.ts";
import { hashKey, need, pyEquals } from "../review/values.ts";
import * as cmd from "./command.ts";
import { PyOSError, PyUnicodeError, PyValueError } from "./forge/errors.ts";
import * as att from "./review-attestation.ts";
import * as exc from "./review-exceptions.ts";

type Row = Readonly<Record<string, unknown>>;
type Cat = sel.Catalog;
type S = ReadonlySet<string>;
type Pol = ApprovalPolicy;
type Rev = readonly [unknown, unknown];
type Auth = readonly [Row, string, boolean] | null;
type Fail = readonly [string, string | undefined, boolean, boolean, S, S];
type Usable = readonly [string, unknown, unknown, unknown, readonly Cat[]];
const H = "hold landing; ";
const SEL = "select --role reviewer";
const OFF = "with the current offers";
const PR = ["assets", "catalog", "ledger"];
const DF = "defer until discovery exposes another family and verify the review attestation";
const ST = "refresh the live review status and attestation through the trusted process and run ";
const LD = "restore access to the implementation ledger and catalog";
const RR_TL =
  ' --from-report "$REVIEW_REPORT_FILE" --run-id "$REVIEW_RUN_ID" --evidence "$REVIEW_EVIDENCE" --reviewer "$REVIEWER" --implementer "$IMPLEMENTER"';
const opt = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const hold = (reason: string, a: string): Stop => ({ rc: 3, reason, action: H + a });
export type ApprovalPolicy = att.AttestPol & {
  readonly approvalAssets: Cat;
  readonly attestation: Row;
  readonly ref: string;
  readonly now: sel.Now;
  readonly aliases: ReadonlyMap<string, string>;
  readonly options: Row;
  readonly required: boolean;
  readonly legacyItem: { readonly repo: string; readonly ref: string } | null;
};
export type ReviewEvidence = {
  readonly available: readonly string[] | null;
  readonly catalog: Cat | null;
  readonly rebaseErrors: ReadonlySet<number>;
  readonly rows: readonly Row[];
  readonly head: string;
  readonly ready: readonly Row[];
  readonly chain: Row | null;
};
export type ReceiptResult = { author: Row; review: Row } | { author: Row; exception: Row } | null;
export type ReceiptPorts = {
  readonly implementationReceipt: (base: unknown, head: unknown, cap: boolean) => Row;
  readonly scopeRows: (base: unknown, head: unknown, cap: boolean, attRow?: Row) => readonly Cat[];
  readonly shadowMatch?: (row: Row, ok: boolean) => boolean;
  readonly emit: (line: string) => void;
};
export type ApprovalInput = {
  readonly a: cmd.LandArgs;
  readonly replay: cmd.LandArgs;
  readonly repoDir: string;
  readonly clearing: boolean;
  readonly item: { readonly repo: string; readonly itemId: string } | null;
  readonly gateInputs: Row;
  readonly policy: Pol;
  readonly evidence: ReviewEvidence;
  readonly capRecovery: string | null;
};
export type ApprovalPorts = ReceiptPorts & att.AttestPorts & { loadCatalog(opt: boolean): Cat };
export type Stop = { rc: 3; reason: string; action: string; recovery?: string };
type Ok = {
  readonly catalog: Cat | null;
  readonly attested: ReadonlyMap<Row, att.Attest>;
  readonly qualifying: ReceiptResult;
  readonly ready: readonly Row[];
};
export type Approved = Ok | Stop;
export type ReceiptCtx = readonly [Row, Pol, ReviewEvidence, Cat, unknown];
function usableOf(cat: Cat, p: Pol, view: ReturnType<typeof sel.reviewOffers>, u: Usable): S {
  const [risk, auth, b, h, rows] = u;
  const fl = sel.reviewerFloor(cat, p.assets, auth, { risk, base: opt(b), head: opt(h), rows });
  return sel.families(sel.usableModels(cat, view.assets, view.offers, p.now, fl, view.poolId));
}
function matchExc(ctx: ReceiptCtx, base: string | undefined, io: ReceiptPorts): Row | null {
  const [a, p, e, , app] = ctx;
  if (!Array.isArray(app)) return null;
  const br = new Set<string>(p.legacyItem === null ? [p.ref] : [p.ref, p.legacyItem.ref]);
  const raw = opt(a["ref"]);
  for (const item of app as readonly unknown[]) {
    if (!exc.validWaiver(item)) continue;
    const r = item as Row;
    const refs = Object.hasOwn(r, "verification") && raw !== undefined ? new Set([...br, raw]) : br;
    if (exc.reviewExceptionMatches(r, [{ ...p }, refs, base, e.head], io.shadowMatch)) return r;
  }
  return null;
}
function checkOpt(ctx: ReceiptCtx, author: Row): null {
  const [, p, e, cat] = ctx;
  const am = receiptAuthorModel(cat, author.model);
  if (am === undefined) return null;
  const ids = e.ready.flatMap((r) => (typeof r.model === "string" ? [r.model] : []));
  const ok = ids.some((n) => {
    const r = rm.resolveReviewModel(cat, n, true);
    const bad = r !== undefined && rm.sameModel(am, r) && n !== rm.modelId(r);
    return r !== undefined && rm.freshContextEligible(am, r) && !bad;
  });
  const m = `run ${SEL} --implementer ${rm.modelId(am)} --ref ${p.ref} ${OFF} and record an independent review at ${e.head}`;
  if (ids.length > 0 && !ok) throw new PyValueError(m);
  return null;
}
function failMsg(ctx: ReceiptCtx, author: Row, f: Fail): string {
  const [, p, e] = ctx;
  const [fam, b, same, allowExc, fams, usable] = f;
  const h = e.head;
  if (e.available !== null) {
    const x = allowExc ? " or ask the owner to record an authorized exception for this range" : "";
    if (same) return `request a fresh-context review of ${att.shown(b)}..${h} in this harness${x}`;
    if ((fams.size === 1 && fams.has(fam)) || fams.size === 0)
      return `defer this land until discovery exposes another family${x}`;
    if ([...usable].every((u) => u === fam)) {
      const r = att.truthy(b) && h !== "" ? ` --base ${b} --head ${h}` : "";
      return `${SEL}${r} ${OFF} and record a cross-family review at ${h}, or rerun on quota recovery${x}`;
    }
    return `${SEL} ${OFF} and record a cross-family review at ${h}${x}`;
  }
  const am = att.shown(need(author, "model"));
  const ld = `${SEL} --risk high --implementer ${am} --ref ${p.ref} ${OFF}; `;
  if (same) return `${ld}record a fresh-context review at ${h}`;
  return `${ld}record a review from outside ${fam} at ${h}, or rerun on quota recovery`;
}
function readAuthor(ctx: ReceiptCtx, rev: Rev, io: ReceiptPorts): Auth {
  const [a, p, , cat] = ctx;
  const src = a["cap_source"];
  const hasSrc = Array.isArray(src) && src.length === 2;
  let author = io.implementationReceipt(rev[0], rev[1], hasSrc);
  if (!att.truthy(author) && hasSrc) author = io.implementationReceipt(src[0], src[1], true);
  const fam = sel.family(receiptModel(cat, author));
  const am = opt(author.model);
  const res = fam === undefined && am !== undefined ? sel.resolveImplementer(cat, am) : undefined;
  if (res !== undefined && sel.family(res) === undefined) {
    const m = `set a non-empty family for ${rm.modelId(res)} in the catalog and rerun land-check`;
    throw new PyValueError(m);
  }
  if (fam === undefined || (author.role !== "implementer" && author.role !== "orchestrator")) {
    if (!p.required && !p.signal.startsWith("status:review/cross-family/")) return null;
    const m = `record scope --base ${att.shown(rev[0])} --ref ${p.ref} --author P:M@E --author-role ROLE at ${att.shown(rev[1])}`;
    throw new PyValueError(m);
  }
  return [author, fam, hasSrc];
}
function emitRev(e: ReviewEvidence, a: Row, f: string, q: Row, io: ReceiptPorts): ReceiptResult {
  const rel = pyEquals(f, q.family) ? "same-family" : "cross-family";
  const isS = att.truthy(q.model) && pyEquals(q.model, q.implementer);
  const tag = isS ? " (same-model, fresh context)" : "";
  const lbl = (e.available === null ? `${rel} ${f} -> ${att.shown(need(q, "family"))}` : rel) + tag;
  const run = Array.from(need(q, "run_id") as string);
  const rt = run.length <= 100 ? run.join("") : run.slice(0, 99).join("") + "\u2026";
  io.emit(`review receipt: ${lbl}; run ${rt}; author role ${att.shown(a.role)}; head ${e.head}`);
  return { author: a, review: q };
}
export function landingReceipt(ctx: ReceiptCtx, io: ReceiptPorts): ReceiptResult {
  const [a, p, e, cat] = ctx;
  const rawB = opt(a["base"]);
  if (rawB !== undefined && !isAscii(rawB)) throw new Defer("non-ASCII --base");
  const base = rawB !== undefined ? rawB.toLowerCase() : undefined;
  const ch = e.chain;
  const rev: Rev =
    ch !== null && att.truthy(ch) && Object.hasOwn(ch, "review_run")
      ? [need(ch, "review_base"), need(ch, "review_head")]
      : [base ?? null, e.head];
  const resolved = readAuthor(ctx, rev, io);
  if (resolved === null) return null;
  const [author, fam, hasSrc] = resolved;
  const view = sel.reviewOffers(cat, p.assets, e.available ?? undefined);
  const fams = sel.families(view.models);
  const risk = p.required ? "high" : (opt(a["risk"]) ?? "");
  const sr = io.scopeRows(rev[0], rev[1], hasSrc);
  const usable = usableOf(cat, p, view, [risk, author.model, rev[0], rev[1], sr]);
  const exp = explicitCrossFamily(p.parsed);
  const same = sameFamilyAllowed(p.required, p.options, exp, fams, fam, usable);
  const qo = { sameFamilyRange: same ? rev : undefined, verifiedTransitions: true };
  const q = qualifyingReview(e.rows, e.ready, cat, author, fam, qo);
  if (q !== undefined) return emitRev(e, author, fam, q, io);
  if (!p.required && p.signal === "none") return checkOpt(ctx, author);
  const allowExc = p.signal === "none" && att.truthy(need(p.options, "allow_authorized_exception"));
  const matched = allowExc ? matchExc(ctx, base, io) : null;
  if (matched !== null) {
    io.emit(`review receipt: authorized exception ${att.shown(matched.approval)}; head ${e.head}`);
    return { author, exception: matched };
  }
  throw new PyValueError(failMsg(ctx, author, [fam, base, same, allowExc, fams, usable]));
}
function scopeRecovery(inp: ApprovalInput): string {
  const [a, dir, p] = [inp.a, inp.repoDir, inp.policy];
  const lo = p.ref.toLowerCase();
  if (lo.startsWith("http:-") || lo.startsWith("https:-")) throw new Defer("URL recovery");
  const [b, h] = [a["base"], a["head"]];
  const sArgs = ["--repo", dir, "--base", att.shown(b), "--head", att.shown(h), "--ref", p.ref];
  const sc = `${cmd.orchCommand(a, "scope", sArgs, PR)} --author "$AUTHOR" --author-role "$AUTHOR_ROLE"`;
  const rArg = p.repo !== null && p.repo !== "" ? ["--repo", p.repo] : [];
  const fArgs = ["--repo-dir", dir, ...rArg, "--ref", p.ref];
  const [fb, fh] = [att.truthy(b), att.truthy(h)];
  if (fb) fArgs.push("--base", att.shown(b));
  if (fh) fArgs.push("--head", att.shown(h));
  const fl = (fb ? "" : ' --base "$REVIEW_BASE"') + (fh ? "" : ' --head "$REVIEW_HEAD"');
  return `${sc} && ${cmd.orchCommand(a, "review-round", fArgs, PR)}${fl}${RR_TL}`;
}
function attestHold(inp: ApprovalInput, fams: S): Stop {
  const [p, e, cap] = [inp.policy, inp.evidence, inp.capRecovery ?? ""];
  const g = cmd.optStr(inp.replay, "attestation");
  const aa = ["--attestation", g !== undefined && g !== "" ? g : "review-attestation.json"];
  const lc = cmd.landCheckCommand(inp.replay, aa, ["attestation"]);
  if (p.signal.startsWith("status:review/cross-family/")) return hold("signal-status", ST + lc);
  const sc = need(p.options, "scoped_cross_family_requirement");
  const single = fams.size === 1 ? [...fams][0] : undefined;
  const hasS = single !== undefined && p.required && (sc === "strict" || pyEquals(sc, true));
  if (hasS && e.ready.some((r) => pyEquals(r.author_family ?? null, single)))
    return hold("attestation-family", cap !== "" ? cap : DF);
  const d = e.available === null ? "cross-family" : "independent";
  const scT = inp.item !== null ? "this forge item and exact head" : "this exact head";
  return hold(
    "review-attestation",
    `verify the ${d} review attestation for ${scT} and rerun ${lc}`,
  );
}
function checkAttest(inp: ApprovalInput, io: ApprovalPorts, cat: Cat): Map<Row, att.Attest> | Stop {
  const [a, p, e] = [inp.a, inp.policy, inp.evidence];
  const view = sel.reviewOffers(cat, p.assets, e.available ?? undefined);
  const fams = sel.families(view.models);
  const exp = explicitCrossFamily(p.parsed);
  const cache = new Map<string, S>();
  const risk = p.required ? "high" : (cmd.optStr(a, "risk") ?? "");
  const out = new Map<Row, att.Attest>();
  for (const row of e.ready) {
    const key = `${hashKey(row.implementer)}|${hashKey(row.base)}|${hashKey(row.head)}`;
    let u = cache.get(key);
    if (u === undefined) {
      const sr = io.scopeRows(row.base, row.head, false, row);
      cache.set(key, (u = usableOf(cat, p, view, [risk, row.implementer, row.base, row.head, sr])));
    }
    const okS = sameFamilyAllowed(p.required, p.options, exp, fams, opt(row.author_family), u);
    const sf = okS ? (row.author_family ?? null) : null;
    const acc = att.validAttestation([p.attestation, row, e.head, sf, inp.item], { ...p }, cat, {
      ...io,
    });
    if (acc !== null) out.set(row, acc);
  }
  return out.size > 0 ? out : attestHold(inp, fams);
}
export function landingReviewApproval(inp: ApprovalInput, io: ApprovalPorts): Approved {
  const [a, p, e, cap] = [inp.a, inp.policy, inp.evidence, inp.capRecovery ?? ""];
  let [cat, ready, qual]: [Cat | null, readonly Row[], ReceiptResult] = [e.catalog, e.ready, null];
  let attested: ReadonlyMap<Row, att.Attest> = new Map();
  if (p.signal !== "none") {
    const ch = checkAttest(inp, io, (cat ??= io.loadCatalog(true)));
    if (!(ch instanceof Map)) return ch;
    [attested, ready] = [ch, ready.filter((r) => ch.has(r))];
  }
  if (p.required || ready.some((r) => att.truthy(r.family))) {
    try {
      const raw = att.reviewPref(p.approvalAssets, "authorized_exceptions");
      const app = exc.applicableApprovals(exc.yamlToPlain(raw), inp.gateInputs.waived_verification);
      const rows = e.rows.filter((_, i) => !e.rebaseErrors.has(i + 1));
      const emit = inp.clearing ? (): void => undefined : io.emit;
      cat ??= io.loadCatalog(false);
      qual = landingReceipt([a, p, { ...e, rows, ready }, cat, app], { ...io, emit });
    } catch (err) {
      if (err instanceof PyOSError || err instanceof PyUnicodeError)
        return hold("implementation-ledger", LD);
      if (err instanceof PyValueError) {
        const h = hold("review-required", cap !== "" ? cap : err.message);
        const ok = cmd.oneCall(a) && cap === "" && err.message.startsWith("record scope ");
        return ok ? { ...h, recovery: scopeRecovery(inp) } : h;
      }
      throw err;
    }
  }
  return { catalog: cat, attested, qualifying: qual, ready };
}
