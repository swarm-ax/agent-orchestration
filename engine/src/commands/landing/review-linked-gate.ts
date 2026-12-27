import { pythonRegex } from "../../parity/regex.ts";
import { cleanRef } from "../../projection/clean-ref.ts";
import type { Entry } from "../review/ledger-read.ts";
import { holdAction, linkedFindings, type Recorded } from "../review/linked-findings.ts";
import { Defer } from "../review/report-text.ts";
import { runKey } from "../review/resolutions.ts";
import { reviewFixCommand } from "../review/round-commands.ts";
import { reviewRow } from "../review/row-types.ts";
import * as ld from "./entry.ts";
import type { LinkedGateInput, LinkedGateResult } from "./review-findings.ts";

type Row = Recorded["row"];
type StrSet = ReadonlySet<string>;
type FixSpec = Parameters<typeof reviewFixCommand>[1];
type FixArgs = Omit<FixSpec, "delta" | "rebase" | "resolves"> & { resolves?: readonly string[] };
type LinkedPol = { ref: string; names: StrSet; trustedNames?: StrSet; aliases: ld.Aliases };
const SUSPICIOUS = pythonRegex("[/\\\\]|^\\.|^t3-[a-f0-9]{6,}$|^wt(?:-|$)|-[a-f0-9]{8,}$", "i");
const BLOCKING = ["findings", "blocking", "blocked", "fail", "failed", "redesign"];

export function sanitizeValue(v: unknown, d = 0): unknown {
  if (d > 64) throw new Defer("deep input");
  if (v instanceof Map) {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Array.from(v)) {
      if (typeof k !== "string" || k === "__proto__") throw new Defer("bad map key");
      out[k] = sanitizeValue(val, d + 1);
    }
    return out;
  }
  if (Array.isArray(v)) return v.map((x) => sanitizeValue(x, d + 1));
  if (typeof v !== "object" || v === null) return v;
  if (Object.hasOwn(v, "__proto__")) throw new Defer("unsupported __proto__");
  for (const val of Object.values(v)) sanitizeValue(val, d + 1);
  return v;
}

export const suspiciousRepo = (r: unknown): boolean =>
  typeof r !== "string" || r === "" || r === "unknown" || SUSPICIOUS.test(r);

export function reviewDiscovery(a: ld.LandArgs): string[] | null {
  sanitizeValue(a);
  const raw = ld.optStr(a, "review_discovery") ?? ld.optStr(a, "available");
  if (raw === undefined) return null;
  return raw.split(",").flatMap((p) => (p.trim() !== "" ? [p.trim()] : []));
}

export function landingFixCommand(a: ld.LandArgs, s: FixArgs): string {
  sanitizeValue(a);
  const spec = { ...s, delta: null, rebase: null, resolves: s.resolves ?? [] };
  return reviewFixCommand({ ...a, cmd: undefined }, { ...spec });
}

const isIssueBlocking = (r: Row): boolean =>
  r.blocking === true ||
  (Array.isArray(r.findings) && r.findings.length > 0) ||
  (typeof r.result === "string" && BLOCKING.includes(r.result.toLowerCase()));

function cleanResolves(row: Row, allow: boolean, rk: string | undefined): Row {
  if (!Object.hasOwn(row, "resolves") || !Array.isArray(row.resolves)) return row;
  const kept = allow ? row.resolves.filter((x) => rk === undefined || runKey(x) !== rk) : [];
  return kept.length === row.resolves.length ? row : { ...row, resolves: kept };
}

export function collectLinkedRounds(
  entries: readonly Entry[],
  p: LinkedPol,
  issueRefs: readonly string[],
  legacy: boolean,
): { pr: Recorded[]; issues: Recorded[] } {
  const norm = (r: string) => (legacy ? cleanRef(r) : r);
  const [prKey, issueSet] = [norm(p.ref), new Set(issueRefs.map(norm))];
  const [trusted, seen] = [p.trustedNames ?? p.names, new Set<string>()];
  const [pr, issues]: [Recorded[], Recorded[]] = [[], []];
  for (const [at, raw] of [...entries].reverse()) {
    if (raw.get("event") !== "review-round") continue;
    const row = reviewRow(raw);
    sanitizeValue(row);
    const name = ld.aliasRepo(row.repo, p.aliases);
    const ref = typeof row.ref === "string" ? norm(row.ref) : null;
    if (name === null || !p.names.has(name) || ref === null) continue;
    if (ref !== prKey && !issueSet.has(ref)) continue;
    const rk = runKey(row.run_id);
    const key = JSON.stringify([ref, rk ?? at]);
    const canRes = trusted.has(name) && !seen.has(key);
    seen.add(key);
    if (ref === prKey) {
      if (canRes) pr.push({ at, ref, row: cleanResolves(row, true, rk) });
    } else if (isIssueBlocking(row) || canRes)
      issues.push({ at, ref, row: cleanResolves(row, canRes, rk) });
  }
  return { pr: pr.reverse(), issues: issues.reverse() };
}

export function evaluateLinkedFindings(
  i: LinkedGateInput & Record<"repoDir" | "repo" | "ref", string>,
): LinkedGateResult {
  sanitizeValue([i.a, i.options, i.pr, i.issues]);
  const base = ld.optStr(i.a, "base") ?? null;
  const mkFix = (rs: readonly string[]) => landingFixCommand(i.a, { ...i, base, resolves: rs });
  const landing = { base: base?.toLowerCase() ?? null, head: i.head };
  const ind: Pick<LinkedGateInput, "independence"> =
    i.independence === undefined ? {} : { independence: i.independence };
  const req = { pr: i.pr, issues: i.issues, landing, options: i.options, ...ind };
  const { holds: rawH, ignored: ignoredLinked } = linkedFindings(req, i.foreign);
  const prRefs = new Set([i.ref, ...i.pr.map((r) => r.ref)]);
  const holds = rawH.filter((h) => !prRefs.has(h.ref));
  const held = holdAction({ holds, ignored: ignoredLinked }, i.fixCommand ?? mkFix);
  if (held === undefined) return { kind: "clear", ignoredLinked };
  const stop = ld.hold("review-findings", held.action);
  return { kind: "hold", stop, lines: held.lines, ignoredLinked };
}
