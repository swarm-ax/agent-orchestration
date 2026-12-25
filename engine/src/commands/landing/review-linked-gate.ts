import { pythonRegex } from "../../parity/regex.ts";
import { cleanRef } from "../../projection/clean-ref.ts";
import type { Entry } from "../review/ledger-read.ts";
import type { Recorded } from "../review/linked-findings.ts";
import { Defer } from "../review/report-text.ts";
import { reviewFixCommand } from "../review/round-commands.ts";
import { reviewRow } from "../review/row-types.ts";
import * as ld from "./entry.ts";
import * as rf from "./review-findings.ts";

type FixSpec = Parameters<typeof reviewFixCommand>[1];
type FixArgs = Omit<FixSpec, "delta" | "rebase" | "resolves"> & { resolves?: readonly string[] };
const SUSPICIOUS = pythonRegex("[/\\\\]|^\\.|^t3-[a-f0-9]{6,}$|^wt(?:-|$)|-[a-f0-9]{8,}$", "i");

export function sanitizeValue(v: unknown, d = 0): unknown {
  if (d > 64) throw new Defer("deep input");
  if (v instanceof Map) {
    const out: Record<string, unknown> = {};
    for (const [k, val] of v) {
      if (typeof k !== "string" || k === "__proto__") throw new Defer("bad map key");
      out[k] = sanitizeValue(val, d + 1);
    }
    return out;
  }
  if (Array.isArray(v)) return v.map((x) => sanitizeValue(x, d + 1));
  if (typeof v === "object" && v !== null) {
    if (Object.hasOwn(v, "__proto__")) throw new Defer("unsupported __proto__");
    for (const val of Object.values(v)) sanitizeValue(val, d + 1);
  }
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
  return reviewFixCommand({ ...a, cmd: undefined }, spec);
}

export function collectLinkedRounds(
  entries: readonly Entry[],
  p: { ref: string; names: ReadonlySet<string>; aliases: ld.Aliases },
  issueRefs: readonly string[],
  legacy: boolean,
): { pr: Recorded[]; issues: Recorded[] } {
  const norm = (r: string) => (legacy ? cleanRef(r) : r);
  const [prKey, issueSet] = [norm(p.ref), new Set(issueRefs.map(norm))];
  const [pr, issues]: [Recorded[], Recorded[]] = [[], []];
  for (const [at, raw] of entries) {
    if (raw.get("event") !== "review-round") continue;
    const row = reviewRow(raw);
    sanitizeValue(row);
    const name = ld.aliasRepo(row.repo, p.aliases);
    const ref = typeof row.ref === "string" ? norm(row.ref) : null;
    if (name !== null && p.names.has(name) && ref !== null)
      (ref === prKey ? pr : issueSet.has(ref) ? issues : null)?.push({ at, ref, row });
  }
  return { pr, issues };
}

export function evaluateLinkedFindings(
  i: rf.LinkedGateInput & Record<"repoDir" | "repo" | "ref", string>,
): rf.LinkedGateResult {
  sanitizeValue([i.a, i.options, i.pr, i.issues]);
  const base = ld.optStr(i.a, "base") ?? null;
  const fix = (resolves: readonly string[]) => landingFixCommand(i.a, { ...i, base, resolves });
  return rf.landingLinkedFindings({ ...i, fixCommand: i.fixCommand ?? fix });
}
