import { preference } from "../../core/assets.ts";
import type { YamlMap } from "../../core/yaml.ts";
import { isMap, truthy, type Row } from "../review/projection.ts";
import { Defer } from "../review/report-text.ts";
import { verificationAction } from "../review/verification-hold.ts";
import * as ld from "./entry.ts";
import { landingFixCommand, sanitizeValue } from "./review-linked-gate.ts";
import { pendingVerification, type PendingVerificationInput } from "./review-verification.ts";
import { validWaiver } from "./review-waiver.ts";

type Str = string | null;
type PV = PendingVerificationInput;
export type ShadowMatcher = (r: Row, ok: boolean, reader: string, repo: string) => boolean;
export type VerificationOptions = PV["options"] & { allow_authorized_exception?: boolean };
export type VerificationPorts = Pick<PV, "qualifies" | "coversGap"> & {
  checkoutRef: () => string;
  fixCommand?: ((ref: string, base: Str, head: Str) => string) | undefined;
  scopeCommand?: ((ref: string, base: string, head: string) => string) | undefined;
  shadowMatch?: ShadowMatcher | undefined;
};
export type CheckVerificationInput = VerificationPorts &
  Pick<PV, "rows" | "accepted" | "rebaseErrors" | "authorFor"> &
  Record<"repoDir" | "repo" | "ref" | "defaultAssets" | "head", string> &
  Record<"itemRef" | "legacyItemRef", Str> & {
    a: ld.LandArgs;
    aliases: ld.Aliases;
    options: VerificationOptions;
    approvalAssets: YamlMap;
    clearing: boolean;
  };
export type VerificationCheckResult =
  | { kind: "clear" }
  | { kind: "waived"; waivedVerification: Row; lines: string[] }
  | { kind: "hold"; stop: ld.LandingStop; lines: string[] };

function unexecutedItems(pending: readonly Row[]): string[] {
  if (pending.length === 0) throw new Defer("empty pending");
  const out = new Set<string>();
  for (const { unexecuted: u } of pending) {
    if (!Array.isArray(u) || !u.every((x) => typeof x === "string")) throw new Defer("bad items");
    for (const x of u) out.add(x);
  }
  return [...out];
}

export function reviewExceptionMatches(
  raw: unknown,
  repo: string,
  refs: ReadonlySet<string>,
  aliases: ld.Aliases,
  [base, head]: readonly [Str, string],
  shadow?: ShadowMatcher,
): boolean {
  const r = sanitizeValue(raw);
  if (!isMap(r)) return false;
  const ok = ld.aliasRepo(r.repo, aliases) === repo && r.base === base && r.head === head;
  const hit = typeof r.ref === "string" && refs.has(r.ref);
  return ok && (shadow !== undefined ? shadow(r, hit, "exception", repo) : hit);
}

function findWaiver(i: CheckVerificationInput, items: string[], refs: ReadonlySet<string>, b: Str) {
  const list = preference(i.approvalAssets, "review.authorized_exceptions");
  if (!truthy(i.options.allow_authorized_exception) || !Array.isArray(list)) return null;
  for (const rawW of list) {
    if (!validWaiver(rawW)) continue;
    const w = sanitizeValue(rawW) as Row;
    const cov = Array.isArray(w.verification) ? w.verification : [];
    const hit = items.every((x) => cov.includes(x));
    if (hit && reviewExceptionMatches(w, i.repo, refs, i.aliases, [b, i.head], i.shadowMatch))
      return w;
  }
  return null;
}

export function checkLandingVerification(i: CheckVerificationInput): VerificationCheckResult {
  sanitizeValue([i.a, i.options, i.rows, i.approvalAssets]);
  const raw = ld.optStr(i.a, "base");
  const base = raw !== undefined && raw !== "" ? raw.toLowerCase() : (raw ?? null);
  const { pending, missingScope } = pendingVerification({
    ...i,
    options: { ...i.options },
    landingRange: [base, i.head],
  });
  if (pending.length === 0) return { kind: "clear" };
  const [ref, items] = [i.itemRef ?? i.checkoutRef(), unexecutedItems(pending)];
  const leg = i.legacyItemRef;
  const refs = new Set([i.ref, ref, ...(leg !== null && leg !== "" ? [leg] : [])]);
  const w = findWaiver(i, items, refs, base);
  if (w !== null) {
    const msg = `required verification waiver: same-family-only evidence for ${items.join(", ")}; owner waiver ${String(w.approval)}`;
    const waivedVerification = { items, waiver: w, evidence: "same-family-only" };
    return { kind: "waived", waivedVerification, lines: i.clearing ? [] : [msg] };
  }
  if (missingScope !== null) {
    const [mb, mh] = missingScope;
    const args = ["--repo", i.repoDir, "--base", mb, "--head", mh, "--ref", ref];
    const scope = ld.orchCommand(i.a, "scope", args, ["assets", "catalog", "ledger"]);
    const cmd =
      i.scopeCommand?.(ref, mb, mh) ?? `${scope} --author "$AUTHOR" --author-role "$AUTHOR_ROLE"`;
    const act = `hold required verification (${items.join(", ")}); record scope with ${cmd}; then rerun land-check`;
    return { kind: "hold", stop: ld.hold("required-verification", act), lines: [] };
  }
  const { a, repoDir, repo, options, defaultAssets } = i;
  const impl = pending.at(-1)?.implementer;
  const row: Row = { unexecuted: items, implementer: impl, base, head: i.head };
  const fixCommand = (b: unknown, h: unknown) => {
    const [bs, hs] = [(b as Str) ?? null, (h as Str) ?? null];
    const spec = { repoDir, repo, ref, base: bs, head: hs };
    return i.fixCommand?.(ref, bs, hs) ?? landingFixCommand(a, spec);
  };
  const rawA = ld.optStr(a, "assets");
  const assets = rawA !== undefined && rawA !== "" ? rawA : defaultAssets;
  const opts: Row = { allow_authorized_exception: truthy(options.allow_authorized_exception) };
  const vIn = { a, repoDir, repo, ref, assets, options: opts, fixCommand };
  const stop = ld.hold("required-verification", verificationAction(vIn, row));
  return { kind: "hold", stop, lines: [] };
}
