import { preference } from "../../core/assets.ts";
import { pyRepr } from "../../core/policy-text.ts";
import { strip, type YamlMap } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { cleanRef } from "../../projection/clean-ref.ts";
import { norm } from "../../reviewer-selection/text.ts";
import { followupOrigin, followupSelectors } from "../assets/followups-actions.ts";
import * as ld from "./entry.ts";
import type { FollowupContext } from "./followups.ts";
import { validPolicyRef } from "./review-exceptions.ts";
type Id = ld.ForgeItem;
export type AssociationScope = "match" | "hold" | "skip";
const key = (ref: string) => norm(cleanRef(strip(ref)) ?? "");
const routes = "(pull-requests|pulls?|merge_requests|issues)";
const suffix = "(files|changes|diffs|checks|overview|conversation)";
const web = pythonRegex(
  String.raw`^(https?)://([^/?#@\s]+/.+?)(?:/-)?/${routes}/([1-9][0-9]*)(?:/(?:${suffix}|commits(?:/[a-f0-9]+)?))?/?(?:\?[^#\s]*)?(?:#[^\s]*)?\Z`,
  "i",
);
const flatSuffix = `(?:${suffix}|commits(?:-[a-f0-9]+)?)`;
const flatRoute = pythonRegex(String.raw`(-${routes}-[0-9]+)(?:-${flatSuffix})?\Z`);
const authority = pythonRegex(String.raw`^(?:localhost|[^/#]*[.:][^/#]*)/[^/#]+/`);
const numbered = pythonRegex(String.raw`^(?:.*#|pr[-_ #]+)([0-9]+)\Z`);
const digits = pythonRegex(String.raw`^[0-9]+\Z`);
function webRef(ref: string) {
  const m = web.exec(ref);
  if (!m) return undefined;
  const repo = ld.policyForgeRepo(m[2] ?? "", m[1]?.toLowerCase() === "https" ? "443" : "80");
  return { route: (m[3] ?? "").toLowerCase(), key: `${repo}#${m[4]}` };
}
const ownerKey = (ref: string, item: Id) =>
  webRef(ref)?.key ??
  (ref.includes("/") && ref.includes("#")
    ? item.repo.startsWith("github.com/")
      ? ref.toLowerCase()
      : ref
    : key(ref));
const spellings = (repo: string, route: string, id: string) =>
  ["https", "http"].flatMap((scheme) =>
    ["", "/-"].map((mid) => cleanRef(`${scheme}://${repo}${mid}/${route}/${id}`)),
  );
function linkedScope(item: Id, label: string, linked: readonly string[]): string | undefined {
  const repo = ld.policyForgeRepo(item.repo, "443");
  const spelling = repo.startsWith("github.com/") ? label.toLowerCase() : label;
  const url = webRef(label);
  for (const link of linked) {
    const issue = ld.parseForgeItem(link);
    if (!issue || ld.policyForgeRepo(issue.repo, "443") !== repo) continue;
    const issueRepo = ld.forgeRepoIdentity(issue.repo);
    const flattened =
      spelling.length < 64 && spellings(issueRepo, "issues", issue.itemId).includes(spelling);
    if (spelling === `${issueRepo}#${issue.itemId}` || flattened) return "canonical";
    if (url?.route === "issues" && url.key === ld.policyKey(issue)) return "possible";
  }
  return undefined;
}
function alternateScope(item: Id, label: string) {
  const repo = item.repo.toLowerCase(),
    id = item.itemId.toLowerCase();
  const host = repo.split("/")[0],
    ref = label.toLowerCase().replace(".git#", "#");
  const target = ld.policyKey({ repo, itemId: id });
  if (ref.includes("://")) {
    const url = webRef(ref);
    return url?.key === target && (url.route !== "issues" || host === "github.com");
  }
  const parsed = ld.parseForgeItem(authority.test(ref) ? ref : `${host}/${ref}`);
  if (ref.includes("/") && parsed) return ld.policyKey(parsed) === target;
  const flat = flatRoute.exec(ref);
  if (flat) {
    const route = flat[2] ?? "";
    const base = ref.slice(0, flat.index + (flat[1]?.length ?? 0));
    const supported = route !== "issues" || host === "github.com";
    return supported && spellings(repo, route, id).includes(base);
  }
  const num = numbered.exec(ref)?.[1];
  if (num !== undefined && (num.startsWith("0") || (digits.test(id) && num !== id))) return false;
  const prefix = ref.split("#").slice(0, -1).join("#");
  return !prefix.includes(".") || prefix === cleanRef(repo);
}
export function association(
  ctx: FollowupContext,
  ref: string,
): (stored: string) => AssociationScope {
  const { policy } = ctx;
  const item = ctx.item ?? ld.parseForgeItem(ref);
  const owners = ld.legacyItemRefs(preference(ctx.assets, "review.legacy_item_refs")) ?? [];
  return (stored) => {
    const label = strip(stored);
    if (!item) {
      if (key(label) === key(ref)) return "match";
      if (key(label) === "current-task") return "hold";
      return "skip";
    }
    const linked = linkedScope(item, label, ctx.linked);
    if (label === ld.forgeRef(item) || linked === "canonical") return "match";
    const owner = owners.find((o) => ownerKey(o.row.ref, o.item) === ownerKey(label, o.item));
    if (owner && ld.policyKey(owner.item) !== ld.policyKey(item)) return "skip";
    if (owner && ld.aliasRepo(owner.row.repo, policy.aliases) === policy.repo) return "match";
    if (linked === "possible" || alternateScope(item, label)) return "hold";
    return "skip";
  };
}
function editCommand(
  a: ld.LandArgs,
  option: "--done" | "--rekey",
  ref: string,
  selector: string,
  target?: string,
): string {
  const args = ref.startsWith("-") ? [`${option}=${ref}`] : [option, ref];
  if (target !== undefined) args.push("--ref", target);
  return `${ld.orchCommand(a, "followups", args, ["assets", "ledger"])} --entry ${selector}`;
}
const shown = (value: string, limit: number): string => {
  const points = Array.from(value);
  return points.length <= limit ? value : points.slice(0, limit - 1).join("") + "…";
};
function associationHint(
  ctx: Omit<FollowupContext, "catalog">,
  ref: string,
  holdRef: string,
): string | undefined {
  const item = ctx.item ?? ld.parseForgeItem(ref);
  if (
    !item ||
    ctx.policy.repo === null ||
    ctx.policy.repo === "" ||
    !validPolicyRef(holdRef) ||
    key(holdRef) === "current-task"
  )
    return undefined;
  const owners = ld.legacyItemRefs(preference(ctx.assets, "review.legacy_item_refs")) ?? [];
  if (owners.some((o) => ld.policyKey(o.item) === ld.policyKey(item))) return undefined;
  const entry = `{${JSON.stringify(ld.forgeRef(item))}: {"repo": ${JSON.stringify(ctx.policy.repo)}, "ref": ${JSON.stringify(holdRef)}}}`;
  return `if this is its item, add ${entry} to preferences.review.legacy_item_refs`;
}
export function holdHints(
  ctx: Omit<FollowupContext, "catalog">,
  ref: string,
  holdRef: string,
  entries: readonly YamlMap[],
): { lines: string[]; action: string } {
  const choices = followupSelectors(entries);
  const target = ld.parseForgeItem(ref) ? ref : "ITEM";
  const assoc = choices.length === 1 ? associationHint(ctx, ref, holdRef) : undefined;
  const lines: string[] = [];
  for (const [selector, entry] of choices) {
    const rekey = editCommand(ctx.a, "--rekey", holdRef, selector, target);
    const done = editCommand(ctx.a, "--done", holdRef, selector);
    const origin = followupOrigin(entry);
    if (choices.length > 1) {
      lines.push(
        `followup: ${origin}; if this is its item, re-key with ${rekey}; if complete, clear it with ${done}`,
      );
      continue;
    }
    if (ld.isLandFollowup(entry) && ld.optStr(ctx.a, "operation") === undefined) {
      const cmd = ld.landCheckCommand(
        ctx.a,
        [`--clear-followup=${holdRef}`, "--entry", selector],
        ["operation", "receipt"],
      );
      lines.push(`if stale, clear and retry: ${cmd}`);
    }
    const base = `re-record the follow-up under its verified item. If this is its item, run ${rekey}`;
    const scope = assoc !== undefined ? `${base}; ${assoc}` : base;
    const action = `hold landing; associate pending review ${pyRepr(shown(holdRef, 80))} (${origin}): ${scope}; if complete, clear it with ${done}`;
    return { lines, action };
  }
  const action = `hold landing; associate pending review ${pyRepr(shown(holdRef, 80))}; choose one entry using the commands above`;
  return { lines, action };
}
