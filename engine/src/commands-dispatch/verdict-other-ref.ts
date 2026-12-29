import { preference } from "../core/entry.ts";
import { pythonRegex } from "../parity/regex.ts";
import { cleanRef } from "../projection/clean-ref.ts";
import type { Accepted } from "./receipt-lookup.ts";
import {
  action,
  deferNow,
  flagValue,
  handled,
  transfersSet,
  type DispatchEnv,
  type DispatchResult,
  type readArgs,
} from "./result.ts";
import { budgetOptions, requireUnderCap } from "./verdict-holds.ts";
import { scanItem } from "./verdict-state.ts";
import {
  CONTROLS,
  hasParentLink,
  ownPolicy,
  PULL,
  sameIdentity,
  dispatchSubjectOf,
} from "./verdict-subject.ts";

const plainLocal = pythonRegex(String.raw`^[A-Za-z][A-Za-z0-9_-]*\Z`);

function ambiguousHistory({ view }: Accepted, repo: string): boolean {
  return view.entries.some(({ row: entry }) => {
    const events = [
      "select",
      "select-receipt",
      "dispatch-check",
      "review-round",
      "gate",
      "friction",
      "usage",
      "handback-receipt",
      "complete",
      "retro",
    ];
    const label = entry.ref;
    if (
      !events.includes(String(entry.event)) ||
      entry.repo !== repo ||
      entry.ref_shadow !== undefined ||
      hasParentLink(entry) ||
      CONTROLS.some((key) => Boolean(entry[key])) ||
      [
        "linked_issues",
        "base",
        "head",
        "old_base",
        "old_head",
        "delta_from",
        "candidate_parent",
      ].some((key) => entry[key] !== undefined && entry[key] !== null)
    )
      return true;
    if (label === undefined && entry.event === "retro") return false;
    if (typeof label !== "string" || !plainLocal.test(label)) return true;
    return (
      entry.ref_identity !== undefined &&
      !sameIdentity(entry.ref_identity, {
        version: 1,
        kind: "local",
        namespace: repo,
        local_id: label,
      })
    );
  });
}

function requireLocalReceipt(accepted: Accepted, ref: string): string {
  const { row, view, assets } = accepted;
  const fail = (): never => deferNow("the receipt names another ref");
  if (
    row.role !== "implementer" ||
    accepted.selectCount !== 0 ||
    row.exact_shorthand === true ||
    row.ref_shadow !== undefined ||
    typeof row.repo !== "string" ||
    typeof row.ref !== "string" ||
    !plainLocal.test(row.ref) ||
    Boolean(row.base) ||
    Boolean(row.head) ||
    view.malformed !== 0 ||
    transfersSet(preference(assets, "review.repo_transfers")) ||
    PULL.exec(ref) === null
  )
    fail();
  const repo = row.repo as string;
  if (
    !sameIdentity(row.ref_identity, {
      version: 1,
      kind: "local",
      namespace: repo,
      local_id: row.ref,
    })
  )
    fail();
  return repo;
}

/** Refuse only a distinct local receipt against a proven pull request with no ambiguous history. */
export function otherRef(
  args: ReturnType<typeof readArgs>,
  accepted: Accepted,
  env: DispatchEnv,
): DispatchResult | undefined {
  const { row, view, assets } = accepted;
  const ref = flagValue(args, "--ref") ?? "";
  if (row.ref === cleanRef(ref) || args.flags.has("--final-review")) return undefined;
  const fail = (): never => deferNow("the receipt names another ref");
  const repo = requireLocalReceipt(accepted, ref);
  if (ambiguousHistory(accepted, repo)) fail();
  const subject = dispatchSubjectOf(
    ref,
    repo,
    assets,
    args.flags.has("--repo-dir") ? { ...env, cwd: env.repoRoot } : env,
  );
  const caps: import("../commands/landing/forge/py-json.ts").PyObject[] = [];
  const history = scanItem(
    args.flags,
    view.entries.map(({ row: item, text }) => ({ row: item, text })),
    row.run_id,
    subject,
    caps,
    true,
  );
  if (history.round || history.other || caps.length > 0) fail();
  requireUnderCap(
    history.rounds,
    { repo: subject.repo, ref: subject.ref },
    budgetOptions(assets, env, ownPolicy(repo, assets, env, args.flags.has("--repo-dir"))),
  );
  return handled(1, [action("pass the same --ref used for select")]);
}
