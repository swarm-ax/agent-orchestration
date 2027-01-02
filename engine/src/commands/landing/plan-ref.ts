// The exact-range plan transfer. Unported identity and history shapes stay with the Python router.
import { isAscii, shellQuote } from "../../commands-dispatch/pycompat.ts";
import { pythonRegex as rx } from "../../parity/regex.ts";
import type { Entry } from "../review/ledger-read.ts";
import { isCommitSha, reviewCommit, type Git } from "../review/refs.ts";
import { Defer } from "../review/report-text.ts";
import { given, landCheckCommand, optStr, withoutPython, type LandArgs } from "./command.ts";
import { parseForgeItem } from "./forge-item.ts";
import { aliasRepo } from "./identity.ts";
import { claim, safe, local, outsidePlan, unboundCap } from "./plan-identity.ts";
import type { LandingPolicy } from "./policy.ts";

const INVALID =
  "hold landing; pass a local plan label with --plan-ref, --adapter and --target HOST/REPO#NUMBER";
const DISCOVERY_OMIT =
  "operation receipt write_receipt adapter forge_state target merge_method".split(" ");
const targetShape = rx(
  String.raw`^(?:[a-z0-9]+(?:-[a-z0-9]+)*\.)+[a-z0-9]+/(?:[A-Za-z0-9_~-]+/)+[A-Za-z0-9_~-]+#[1-9][0-9]*\Z`,
);
export function planRefArgumentHold(a: LandArgs): string | undefined {
  const label = optStr(a, "plan_ref");
  if (label === undefined) return undefined;
  if (
    !given(a, "adapter") ||
    given(a, "forge_state") ||
    (isAscii(label) && (claim(label) || !safe(label))) ||
    !given(a, "target")
  )
    return INVALID;
  const github = a["adapter"] === "github";
  // An arbitrary executable can write even on read. Standalone retains its existing exact-only path.
  if (!github && !withoutPython()) throw new Defer("plan transfer executable adapter");
  if (
    (github ? !safe(label) || claim(label) || a["plan"] === true : !local(label)) ||
    !targetShape.test(optStr(a, "target") ?? "") ||
    ["operation", "receipt", "clear_followup"].some((key) => optStr(a, key) !== undefined)
  )
    throw new Defer("plan transfer argument shape");
  return undefined;
}

function validatePlanPayload(raw: Entry[1]): void {
  const fields = ["repo", "target", "base_ref", "base", "head"];
  raw.forEach((value, key) => {
    if (
      fields.includes(key) ||
      (key === "draft" && value === false) ||
      (key === "body" && typeof value === "string")
    )
      return;
    if (key === "linked_issues" && Array.isArray(value) && value.length === 0) return;
    throw new Defer("plan transfer live payload");
  });
  const branch = raw.get("base_ref");
  if (typeof branch !== "string" || !rx(String.raw`^[A-Za-z0-9_./-]+\Z`).test(branch))
    throw new Defer("plan transfer live branch");
}

// Check the original response before prepareRange can fetch objects or report forge CI.
export function requirePlanProof(
  a: LandArgs,
  raw: Entry[1],
  git: Git,
  remoteRepo: (url: string) => string | null,
): void {
  const target = optStr(a, "target") ?? "";
  const item = parseForgeItem(target);
  const url = git(["remote", "get-url", "--", "origin"]).text.trim();
  if (
    !item ||
    target !== raw.get("target") ||
    item.repo !== raw.get("repo") ||
    a["ref"] !== target ||
    git(["remote"]).text.trim() !== "origin" ||
    (a["adapter"] === "github" ? remoteRepo(url) !== item.repo : url !== `https://${item.repo}.git`)
  )
    throw new Defer("plan transfer live identity");
  validatePlanPayload(raw);
  for (const key of ["base", "head"]) {
    const sha = raw.get(key);
    if (typeof sha !== "string" || !isCommitSha(sha) || reviewCommit(git, sha) !== sha)
      throw new Defer("plan transfer live commit");
  }
}

type PlanProject = Pick<LandingPolicy, "aliases" | "repo" | "ref">;
function planLedgerName(row: Entry[1], p: PlanProject): string {
  const name = row.get("ref");
  if (typeof name !== "string" || !local(name) || aliasRepo(row.get("repo"), p.aliases) !== p.repo)
    throw new Defer("plan transfer ledger identity");
  const id = row.get("ref_identity");
  if (
    id !== undefined &&
    (!(id instanceof Map) ||
      id.size !== 4 ||
      id.get("version") !== 1 ||
      id.get("kind") !== "local" ||
      id.get("local_id") !== name ||
      id.get("namespace") !== row.get("repo"))
  )
    throw new Defer("plan transfer ledger identity");
  return name;
}

function reviewedPlans(entries: readonly Entry[], p: PlanProject, base: string, head: string) {
  const implementations = new Set<string>();
  const reviewed = new Set<string>();
  for (const [, row] of entries) {
    const event = row.get("event");
    if (outsidePlan(row, p.ref)) {
      if (
        row.get("component") === "skill:agent-orchestration" &&
        (event === "implementation" || event === "review-round")
      )
        throw new Defer("plan transfer skill history");
      continue;
    }
    const name = planLedgerName(row, p);
    if (unboundCap(row)) continue;
    if (
      row.get("base") !== base ||
      row.get("head") !== head ||
      (event !== "implementation" && event !== "review-round")
    )
      throw new Defer("plan transfer ledger history");
    if (event === "implementation") {
      if (implementations.has(name)) throw new Defer("plan transfer implementation history");
      implementations.add(name);
    } else {
      if (row.get("dirty") !== false || row.has("candidate_sha256"))
        throw new Defer("plan transfer ledger history");
      if (implementations.has(name)) reviewed.add(name);
    }
  }
  return reviewed;
}

// A verified overlap alone cannot widen the pre-existing approval path.
export function requireExactPlan(
  entries: readonly Entry[],
  project: PlanProject,
  base: string,
  head: string,
  label: string,
): void {
  const reviewed = reviewedPlans(entries, project, base, head);
  if (reviewed.size !== 1 || !reviewed.has(label))
    throw new Defer("plan transfer requires bound reviews");
}

/** The refusal of a `--plan-ref` that no reviewed plan of this range answers to. */
export const unknownPlan = (label: string, replay: LandArgs): string =>
  `hold landing; --plan-ref ${shellQuote(label)} is not the one plan reviewed for this range; find it with ` +
  landCheckCommand(replay, ["--plan"], DISCOVERY_OMIT);

type Binding = { readonly label: string };
export function planBinding(
  a: LandArgs,
  p: LandingPolicy,
  entries: readonly Entry[],
  replay: LandArgs,
): Binding | string | undefined {
  const label = optStr(a, "plan_ref");
  if (label === undefined) return undefined;
  const { repo, ref } = p;
  if (repo === null || repo === "" || p.legacyItem || p.signal !== "none" || p.required)
    throw new Defer("plan transfer policy");
  const [base, head] = [optStr(a, "base") ?? "", optStr(a, "head") ?? ""];
  if (base === head || !isCommitSha(base) || !isCommitSha(head))
    throw new Defer("plan transfer range");
  const reviewed = reviewedPlans(entries, { aliases: p.aliases, repo, ref }, base, head);
  if (reviewed.size === 1) {
    const match = [...reviewed][0] ?? label;
    if (match === label) return { label };
    const retry = landCheckCommand(replay, ["--plan-ref", match], ["plan_ref"]);
    return `hold landing; local plan ${shellQuote(match)} overlaps ${shellQuote(ref)}; run ${retry}`;
  }
  return unknownPlan(label, replay);
}
