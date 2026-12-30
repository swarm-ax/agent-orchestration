// Receipt builders, adjudication disclosure check, and merge-chain ledger append (B7a P8b, #617).
import { preference, type YamlMap, type YamlValue } from "../../core/entry.ts";
import { pythonRegex } from "../../parity/regex.ts";
import * as sel from "../../reviewer-selection/entry.ts";
import { isMap, truthy } from "../review/projection.ts";
import { Defer } from "../review/report-text.ts";
import { runKey } from "../shared/run-id.ts";
import * as p7a from "./entry-p7a.ts";
import * as ld from "./entry.ts";
import {
  LandingInvariant,
  PyFloat,
  PyOSError,
  PyUnicodeError,
  PyValueError,
} from "./forge/entry.ts";
import { pySplit, reviewsLockPath } from "./forge/state-files.ts";

export type Row = Readonly<Record<string, unknown>>;
export type Rows = readonly Row[];
export type Strs = readonly string[];
export type Cat = unknown;
type StrFn = (p: string) => string;
export type StrNull = string | null;
export type Stop = ld.LandingStop;
const H = "## Orchestrator adjudications";
const COMMENT = pythonRegex(String.raw`<!--.*?(?:-->|\Z)`, "sg");
const ADJ_SEC = pythonRegex(`^${H}[ \\t]*\\r?\\n(.*?)(?=^#{1,2}\\s|\\Z)`, "ms");
const WCH = pythonRegex(String.raw`^[\w.-]\Z`);
const AK = "finding_id original_class adjudicated_class reason_code note evidence_ref".split(" ");
const p2 = (n: number) => String(n).padStart(2, "0");
const isoSec = ({ ms, offsetMinutes: o }: sel.Now) => {
  const s = new Date(Math.floor(ms / 1000) * 1000 + o * 60000).toISOString().slice(0, 19);
  return `${s}${o < 0 ? "-" : "+"}${p2(Math.floor(Math.abs(o) / 60))}:${p2(Math.abs(o) % 60)}`;
};
export type PreparedBody = { state: Row } | null;
export type ChainState = readonly [Row | null, string, StrNull];
export type ReceiptPolicy = Record<"required" | "queue", boolean> & {
  signal: string;
  options: ld.JsonObject;
  legacyItem: Record<"repo" | "ref", string> | null;
  parsed: Row;
  assets: YamlMap;
  harness?: StrNull | undefined;
};
export type ReceiptFollowups = { holdHours: number; followups: Rows; landingAction: string };
export type ReceiptInputsArg = {
  a: ld.LandArgs;
  policy: ReceiptPolicy;
  policySource: StrNull;
  available: Strs | null;
  catalog: Cat;
  realpath: StrFn;
  followups?: ReceiptFollowups | null | undefined;
};
export type ReceiptEvidenceArg = Record<"ready" | "rows", Rows> & {
  qualifying: p7a.ReceiptResult;
  attested: ReadonlyMap<Row, unknown>;
  waivedVerification?: unknown;
  chain: Row | null;
};
export type MergeChainInput = Record<"ledgerPath" | "ref" | "head", string> &
  Record<"repo" | "attempt", StrNull> & {
    a: ld.LandArgs;
    now: sel.Now;
    chain: Row | null;
    defer: (r: ld.Reminder) => void;
    evidenceRevision?: unknown;
    revalidatedChainState?: (() => ChainState | null) | undefined;
    setEvidenceRevision?: ((rev: unknown) => void) | undefined;
  };
export type MergeChainPorts = {
  realpath: StrFn;
  makedirs: (dir: string) => void;
  lock: (lp: string, w: () => void) => void;
  recheck: (lp: string, dl: number | null, s: () => void) => Stop | null;
  appendLedger: (lp: string, entry: Row, keys: Strs) => void;
  ledgerRevision: () => unknown;
};

const isSur = (a: number, b: number) => a >= 0xd800 && a <= 0xdbff && b >= 0xdc00 && b <= 0xdfff;

function hasToken(sec: string, id: string): boolean {
  const next = (p: number) => (id === "" ? (p < sec.length ? p + 1 : -1) : sec.indexOf(id, p + 1));
  for (let p = id === "" ? 0 : sec.indexOf(id); p !== -1; p = next(p)) {
    const step = p > 1 && isSur(sec.charCodeAt(p - 2), sec.charCodeAt(p - 1)) ? 2 : 1;
    const [b, cp] = [p <= 0 ? "" : sec.slice(p - step, p), sec.codePointAt(p + id.length)];
    if ((b === "" || !WCH.test(b)) && (cp === undefined || !WCH.test(String.fromCodePoint(cp))))
      return true;
  }
  return false;
}

const str = (row: Row, k: string): string => {
  if (typeof row[k] !== "string") throw new Defer(`non-string adjudication ${k}`);
  return row[k];
};

/** `orch_review_adjudicate.render_adjudications_block`. */
export function renderAdjudicationsBlock(events: Rows): string {
  const row = (ev: Row) => {
    const d = Object.hasOwn(ev, "data") ? ev["data"] : ev;
    if (!isMap(d)) throw new LandingInvariant("expected adjudication data to be an object");
    const [id, o, a, r, n, e] = AK.map((k) => str(d, k));
    return `- ${id} (${o} \u2192 ${a}): ${r} \u2014 ${n} (${e})`;
  };
  return [H, ...events.map(row)].join("\n");
}

function activeAdjudications(rows: Rows): Row[] {
  const res = new Set<StrNull>();
  for (const row of rows) {
    if (!Object.hasOwn(row, "resolves")) continue;
    if (!Array.isArray(row["resolves"])) throw new Defer("non-list resolves");
    for (const r of row["resolves"]) res.add(runKey(r) ?? null);
  }
  const active: Row[] = [];
  for (const row of rows) {
    if (res.has(runKey(row["run_id"]) ?? null) || !Object.hasOwn(row, "_adjudications")) continue;
    if (!Array.isArray(row["_adjudications"]))
      throw new LandingInvariant("expected a list of adjudications");
    for (const d of row["_adjudications"]) {
      if (
        !isMap(d) ||
        !Object.hasOwn(d, "actor_role") ||
        (d["actor_role"] === "orchestrator" && !Object.hasOwn(d, "original_class"))
      )
        throw new LandingInvariant("missing adjudication fields");
      if (d["actor_role"] === "orchestrator" && d["original_class"] !== "other") active.push(d);
    }
  }
  return active;
}

/** `orch_review_adjudicate.missing_block`. */
export function missingAdjudicationsBlock(rows: Rows, prep: PreparedBody): StrNull {
  const active = activeAdjudications(rows);
  if (active.length === 0) return null;
  const raw = prep?.state["body"];
  const sec = ADJ_SEC.exec(typeof raw === "string" ? raw.replace(COMMENT, "") : "")?.[1] ?? null;
  const miss = sec === null || active.some((d) => !hasToken(sec, str(d, "finding_id")));
  return miss ? renderAdjudicationsBlock(active) : null;
}

function toYaml(v: unknown, d = 0): YamlValue {
  if (d > 100) throw new Defer("deep catalog");
  if (v === null || typeof v === "boolean" || typeof v === "number" || typeof v === "string")
    return v;
  if (Array.isArray(v)) return (v as readonly unknown[]).map((x) => toYaml(x, d + 1));
  if (!isMap(v)) throw new LandingInvariant("invalid catalog value");
  const out: YamlMap = new Map();
  for (const [k, val] of Object.entries(v)) out.set(k, toYaml(val, d + 1));
  return out;
}

function catalogInfo(cat: Cat, assets: YamlMap, av: Strs | null) {
  const isMapCat = cat instanceof Map;
  const pCat = cat === null ? null : isMapCat ? p7a.yamlToPlain(cat, sel.catalogScalar) : cat;
  if (!(isMapCat ? cat.size > 0 : truthy(cat)) || av === null)
    return { pCat, fams: [] as string[] };
  const { models: exp } = sel.reviewOffers(
    isMapCat ? (cat as YamlMap) : (toYaml(cat) as YamlMap),
    assets,
    av,
  );
  return { pCat, fams: exp ? [...sel.families(exp)].sort(ld.codePointOrder) : [] };
}

function adapterOf(a: ld.LandArgs, rp: StrFn): unknown {
  const raw = a["adapter"] ?? null;
  if (!truthy(raw) || raw === "github") return raw;
  if (typeof raw !== "string") throw new LandingInvariant("expected --adapter to be text");
  return rp(raw);
}

const pickOwn = (row: Row, k: string, fb: unknown): unknown =>
  Object.hasOwn(row, k) ? row[k] : fb;

/** `orch_landing_check.py` lines 206-231: receipt `inputs` payload. */
export function buildReceiptInputs(inp: ReceiptInputsArg): Record<string, unknown> {
  const { a, policy: p, available: av, catalog: cat } = inp;
  const { parsed, assets, signal, options, required, legacyItem, queue, harness } = p;
  const pref = preference(assets, "review.attest");
  const defAtt = pref === "reviewer" || pref === "orchestrator-with-run-id" ? pref : "reviewer";
  const { pCat, fams } = catalogInfo(cat, assets, av);
  const [rawM, adp] = [a["merge_method"], adapterOf(a, inp.realpath)];
  const mm = a["adapter"] === "github" ? (truthy(rawM) ? rawM : "squash") : null;
  const out: Record<string, unknown> = { signal, options, independent_review_required: required };
  Object.assign(out, { legacy_item: legacyItem, policy_source: inp.policySource });
  Object.assign(out, { attest: pickOwn(parsed, "Review-attest", defAtt) });
  Object.assign(out, { high_risk: pickOwn(parsed, "High risk", []) });
  Object.assign(out, { land: pickOwn(parsed, "Land", null) });
  Object.assign(out, { merge_queue: pickOwn(parsed, "Merge-queue", null) });
  Object.assign(out, { merged_result_check: pickOwn(parsed, "Merged-result check", null) });
  Object.assign(out, { merged_result_env: pickOwn(parsed, "Merged-result env", []), adapter: adp });
  Object.assign(out, { merge_method: mm, harness: harness ?? null });
  Object.assign(out, { available: av ? [...av] : null, catalog: pCat, families: fams });
  if (queue) out["enqueue"] = true;
  const mqc = parsed["Merge-queue-checks"];
  if (truthy(mqc)) out["merge_queue_checks"] = mqc;
  const fu = inp.followups;
  if (fu) {
    const configured = preference(assets, "land_hold_hours");
    const holdHours =
      typeof configured === "number" && configured >= 0 && Number.isSafeInteger(fu.holdHours)
        ? new PyFloat(fu.holdHours)
        : fu.holdHours;
    Object.assign(out, { hold_hours: holdHours, followups: [...fu.followups] });
  }
  if (fu) out["landing_action"] = fu.landingAction;
  return out;
}

/** `orch_landing_check.py` lines 205, 232-238: receipt `evidence` payload. */
export function buildReceiptEvidence(inp: ReceiptEvidenceArg): Record<string, unknown> {
  const selRev = truthy(inp.qualifying) ? inp.qualifying : { reviews: [...inp.ready] };
  const out: Record<string, unknown> = { selected: selRev, rounds: [...inp.rows] };
  if (truthy(inp.waivedVerification)) out["waived_verification"] = inp.waivedVerification;
  out["attestations"] = inp.ready
    .filter((r) => inp.attested.has(r))
    .map((r) => inp.attested.get(r));
  if (truthy(inp.chain)) out["merge_chain"] = inp.chain;
  return out;
}

function validChain(c: unknown): boolean {
  if (c === null) return true;
  if (!isMap(c) || Object.hasOwn(c, "__proto__")) return false;
  const m = Object.hasOwn(c, "merges") ? c["merges"] : undefined;
  return m === undefined || (Array.isArray(m) && m.every((x) => typeof x === "string"));
}

function validState(raw: unknown): raw is ChainState {
  return (
    Array.isArray(raw) &&
    raw.length === 3 &&
    validChain(raw[0]) &&
    typeof raw[1] === "string" &&
    (raw[2] === null || typeof raw[2] === "string")
  );
}

function initialState(inp: MergeChainInput): ChainState | undefined {
  const raw = inp.revalidatedChainState ? null : inp.a["_revalidated_chain_state"];
  const state = raw ?? [inp.chain, inp.head, inp.attempt];
  return validChain(inp.chain) && validState(state) ? state : undefined;
}

class InvalidChain extends Error {}

const invalidChain = () =>
  ld.hold(
    "merge-chain-ledger",
    ld.HOLD + "repair the malformed merge chain and rerun land-check with the same range",
  );

/** `orch_landing_base.append_merge_chain_checked`. */
export function appendMergeChainChecked(inp: MergeChainInput, ports: MergeChainPorts): Stop | null {
  const { a, ledgerPath: path, repo, ref, now, chain } = inp;
  const dl = a["_wait_checks_deadline"];
  if (dl !== undefined && dl !== null && typeof dl !== "number")
    throw new LandingInvariant("expected a numeric wait-checks deadline");
  if (!Number.isFinite(now.ms) || !Number.isInteger(now.offsetMinutes))
    throw new LandingInvariant("invalid landing clock or UTC offset");
  const initSt = initialState(inp);
  if (!initSt) return invalidChain();
  const lp = reviewsLockPath(ports.realpath(path));
  ports.makedirs(pySplit(lp)[0]);
  let appended: Row | null = chain;
  const doAppend = (): void => {
    const state = inp.revalidatedChainState?.() ?? initSt;
    // Revalidation can replace the chain under lock. Never retry in another engine here.
    if (!validState(state)) throw new InvalidChain();
    const [ch, h, att] = state;
    appended = ch;
    if (!truthy(ch)) return;
    const base = { event: "merge-review-chain", repo, ref, head: h };
    const entry: Record<string, unknown> = { ...base, ...ch };
    if (Object.hasOwn(entry, "review_run") && truthy(att)) entry["review_run"] = att;
    ports.appendLedger(path, { ...entry, ts: isoSec(now) }, Object.keys(entry));
    inp.setEvidenceRevision?.(ports.ledgerRevision());
  };
  const rev = inp.evidenceRevision ?? a["_landing_evidence_revision"];
  const rec = () => ports.recheck(path, dl ?? null, doAppend);
  try {
    const held = rev === undefined || rev === null ? (ports.lock(lp, doAppend), null) : rec();
    if (held !== null) return held;
  } catch (err) {
    if (err instanceof InvalidChain) return invalidChain();
    if (err instanceof PyOSError || err instanceof PyUnicodeError || err instanceof PyValueError)
      return ld.hold(
        "merge-chain-ledger",
        `${ld.HOLD}restore write access to ${path}, then rerun land-check with the same range`,
      );
    throw err;
  }
  const ms = appended?.["merges"];
  const add = (s: string) =>
    inp.defer({ prefix: "advisory: ", produce: () => `chained merge ${s}` });
  if (Array.isArray(ms)) for (const s of ms) if (typeof s === "string") add(s);
  return null;
}
