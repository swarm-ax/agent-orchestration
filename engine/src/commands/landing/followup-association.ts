import { preference } from "../../core/assets.ts";
import { strip, type YamlMap } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { cleanRef } from "../../projection/clean-ref.ts";
import { norm } from "../../reviewer-selection/text.ts";
import { shown } from "../../supervision/text.ts";
import { followupOrigin, followupSelectors, scalarText } from "../assets/followups-read.ts";
import * as ld from "./entry.ts";
import type { FollowupContext, Match } from "./followups.ts";
import { reprText } from "./forge/py-repr.ts";

type Id = ld.ForgeItem;
type Hold = { ref: string; rows: YamlMap[]; hint: string };
const key = (ref: string) => norm(cleanRef(strip(ref)) ?? "");

export function edit(
  a: ld.LandArgs,
  opt: string,
  ref: string,
  token?: string,
  target?: string,
): string {
  const args = ref.startsWith("-") ? [`${opt}=${ref}`] : [opt, ref];
  if (target !== undefined) args.push("--ref", target);
  const cmd = ld.orchCommand(a, "followups", args, ["assets", "ledger"]);
  return token !== undefined ? `${cmd} --entry ${token}` : cmd;
}

const web = pythonRegex(
  String.raw`^(https?)://([^?#]+?)/(?:-/)?(pull|pulls|pull-requests|merge-requests|issues)/([1-9][0-9]*)(?:/(?:files|commits|checks|conversation|changes))?/?(?:[?#]\S*)?\Z`,
  "i",
);
const qualified = pythonRegex(String.raw`^[^ /]+(?:/[^ /]+)+#[^ #]+\Z`);
const flatRoute = pythonRegex("-(pull|pulls|pull-requests|merge-requests|issues)-([0-9]+)");
const numbered = pythonRegex(String.raw`^(?:.*#|pr[-_ #]+)([0-9]+)\Z`);
const positive = pythonRegex(String.raw`^[1-9][0-9]*\Z`);
const digits = pythonRegex(String.raw`^[0-9]+\Z`);
const webKey = (ref: string) => {
  const m = web.exec(ref);
  return m
    ? ld.policyForgeRepo(m[2] ?? "", m[1]?.toLowerCase() === "https" ? "443" : "80") + "#" + m[4]
    : null;
};
const ownerKey = (ref: string, item: Id) =>
  webKey(ref) ??
  (qualified.test(ref) && item.repo.startsWith("github.com/") ? ref.toLowerCase() : key(ref));

const spellings = (repo: string, route: string, id: string) =>
  ["https", "http"].flatMap((scheme) =>
    ["", "/-"].map((mid) => cleanRef(`${scheme}://${repo}${mid}/${route}/${id}`)),
  );

function linkedScope(item: Id, label: string, linked: readonly string[]) {
  const repo = ld.policyForgeRepo(item.repo, "443");
  const spelling = repo.startsWith("github.com/") ? label.toLowerCase() : label;
  for (const link of linked) {
    const issue = ld.parseForgeItem(link);
    if (!issue || ld.policyForgeRepo(issue.repo, "443") !== repo) continue;
    if (spelling === ld.forgeRef(issue)) return "canonical";
    if (spelling.length < 64 && spellings(issue.repo, "issues", issue.itemId).includes(spelling))
      return "canonical";
    if (web.exec(label)?.[3] === "issues" && webKey(label) === ld.policyKey(issue))
      return "possible";
  }
  return undefined;
}

function alternateScope(item: Id, label: string) {
  const repo = item.repo.toLowerCase(),
    id = item.itemId.toLowerCase();
  const host = repo.split("/")[0],
    ref = label.toLowerCase().replace(".git#", "#");
  const target = ld.policyKey({ repo, itemId: id });
  if (ref.includes("://"))
    return webKey(ref) === target && (web.exec(ref)?.[3] !== "issues" || host === "github.com")
      ? "possible"
      : "other";
  const parsed = ld.parseForgeItem(ref) ?? ld.parseForgeItem(`${host}/${ref}`);
  if (ref.includes("/") && parsed) return ld.policyKey(parsed) === target ? "possible" : "other";
  return flatScope(ref, repo, id);
}

function flatScope(ref: string, repo: string, id: string) {
  const flat = flatRoute.exec(ref);
  if (flat) {
    const prefix = ref.slice(0, flat.index + flat[0].length);
    return spellings(repo, flat[1] ?? "", id).includes(prefix) ? "possible" : "other";
  }
  const num = numbered.exec(ref)?.[1];
  if (num !== undefined && (!positive.test(num) || (digits.test(id) && num !== id))) return "other";
  const prefix = ref.slice(0, ref.lastIndexOf("#"));
  return prefix.includes(".") && prefix !== cleanRef(repo) ? "other" : "possible";
}

function hint(item: Id, repo: string, ref: string) {
  if (key(ref) === "current-task" || (webKey(ref) === null && !ld.validPolicyRef(ref))) return "";
  return `; if this is its item, add {${JSON.stringify(ld.forgeRef(item))}: {"repo": ${JSON.stringify(repo)}, "ref": ${JSON.stringify(ref)}}} to preferences.review.legacy_item_refs`;
}

export function matching(
  ctx: FollowupContext,
  all: YamlMap[],
  ref: string,
): { matches: Match[]; blockers: YamlMap[]; hold: Hold | undefined } {
  const { item, policy } = ctx;
  const owners = ld.legacyItemRefs(preference(ctx.assets, "review.legacy_item_refs")) ?? [];
  const matches: Match[] = [],
    blockers: YamlMap[] = [];
  let hold: Hold | undefined;
  const target = item ? ld.policyKey(item) : null;
  for (const e of all.filter(ld.isLandFollowup)) {
    const stored = scalarText(e.get("ref") ?? "");
    const label = strip(stored);
    const local = key(label);
    const owner = owners.find((o) => ownerKey(o.row.ref, o.item) === ownerKey(label, o.item));
    const edge = owner !== undefined && ld.policyKey(owner.item) === target;
    const adopted = edge && ld.aliasRepo(owner.row.repo, policy.aliases) === policy.repo;
    const s = item
      ? label === ld.forgeRef(item)
        ? "canonical"
        : (linkedScope(item, label, ctx.linked) ?? alternateScope(item, label))
      : local === key(ref)
        ? "canonical"
        : local === "current-task"
          ? "possible"
          : "other";
    if (s === "canonical" || adopted) matches.push([e, stored]);
    else if (s === "possible" && (item === null || owner === undefined || edge)) {
      hold ??= associationHold(
        ctx,
        all,
        stored,
        owners.some((o) => ld.policyKey(o.item) === target),
      );
      blockers.push(e);
    }
  }
  return { matches, blockers, hold };
}

function associationHold(ctx: FollowupContext, all: YamlMap[], ref: string, known: boolean): Hold {
  const rows = all.filter((e) => e.get("ref") === ref);
  const {
    item,
    policy: { repo },
  } = ctx;
  const advice = item && repo !== null && rows.length === 1 && !known ? hint(item, repo, ref) : "";
  return { ref, rows, hint: advice };
}

export function association(
  ctx: FollowupContext,
  hold: Hold,
  ref: string,
  lines: string[],
): string {
  const { a, replay } = ctx;
  const action = `hold landing; associate pending review ${reprText(shown(hold.ref, 80))}`;
  for (const [token, e] of followupSelectors(hold.rows)) {
    const rekey = edit(a, "--rekey", hold.ref, token, ld.parseForgeItem(ref) ? ref : "ITEM");
    const clear = edit(a, "--done", hold.ref, token);
    if (hold.rows.length === 1) {
      const args = [`--clear-followup=${hold.ref}`, "--entry", token];
      const retry = ld.landCheckCommand(replay, args, ["operation", "receipt"]);
      if (ld.isLandFollowup(e) && !ld.named(a, "operation"))
        lines.push("if stale, clear and retry: " + retry);
      return `${action} (${followupOrigin(e)}): re-record the follow-up under its verified item. If this is its item, run ${rekey}${hold.hint}; if complete, clear it with ${clear}`;
    }
    lines.push(
      `followup: ${followupOrigin(e)}; if this is its item, re-key with ${rekey}; if complete, clear it with ${clear}`,
    );
  }
  return action + "; choose one entry using the commands above";
}
