// Cut 5 of the reviewer `select`: the plan pause and the review cap (`work_hold`, `dispatch_hold`).
// Identity admission is not modelled, so a row that could bring one of its holds defers.
import { resolve } from "node:path";

import { requireNoPause } from "../commands-dispatch/pause-check.ts";
import { budgetOptions, capped } from "../commands-dispatch/verdict-holds.ts";
import { type Scan, scanItem } from "../commands-dispatch/verdict-state.ts";
import { capAction } from "../commands/review/report-lines.ts";
import { repoNamer, requireRoot } from "./record-identity.ts";
import type { SelectHost } from "./select-host.ts";
import { deferPlanChain, type Item, itemOf, transferTip } from "./select-subject.ts";
import { deferNow, type RoutingEnv } from "./types.ts";

export type HeldCall = { checkedPlan?: string; ref: string; repo?: string; repoDir?: string };

export type SelectHold = {
  /** The action line; Python prints the advisories, this, and nothing else. */
  hold?: string | undefined;
  /** Printed first: before the report contract, and also before `hold`. */
  advisories: string[];
  /** The rows of the pick carry the advisory's mark. */
  shadowed?: true | undefined;
  /** At least one foreign same-number row was classified via `otherItems` (git history/objects). */
  usedElsewhere?: true | undefined;
  roundRuns?: readonly string[];
  linkedIssues?: readonly string[];
};

const ON_CAP = new Set<unknown>(["final-review", "close-and-redesign", "ask"]);

/** The action line when the ref's rounds use up its cap; `own` reads the repository's policy. */
function capHold(
  rounds: Scan["rounds"],
  assets: SelectHost["assets"],
  env: RoutingEnv,
  {
    ref,
    repo,
    own,
    checkout,
  }: { ref: string; repo: string; own: boolean; checkout: string | undefined },
): string | undefined {
  // With no round there is no cap to reach, whatever the policy says.
  if (rounds.length === 0) return undefined;
  const options = budgetOptions(assets, env, own);
  if (!capped(rounds, { repo, ref }, options)) return undefined;
  if (!ON_CAP.has(options.on_cap)) deferNow("on_cap needs Python");
  const canonical = rounds.at(-1)?.get("ref") ?? ref;
  return capAction({ ref }, canonical, repo, { on_cap: options.on_cap }, checkout);
}

function requireSayableRounds(own: boolean, kind: unknown, other: boolean): void {
  if (other) deferNow("another repository's row has an advisory of its own");
  if (own && kind === "unverified") deferNow("an unverified number's own rounds print an advisory");
}

function requireUnmarked(rounds: number): void {
  if (rounds > 0) deferNow("an unverified number's own rounds mark the row");
}

/** What a hold reads of the call before any ledger row: it only defers. */
export type HeldItem = {
  root: string;
  repo: string;
  item: Item;
  /** `transferTip` of the call's checkout, for an item with a number. */
  tip: string | undefined;
  /** Where git answers about that tip. */
  where: Parameters<typeof transferTip>[0];
  /** Python reads the repository policy only for its own repository or a named checkout. */
  own: boolean;
};

export function heldItem(
  call: HeldCall,
  host: Pick<SelectHost, "assets" | "plansDir">,
  env: RoutingEnv,
): HeldItem {
  const { ref } = call;
  // Python cuts a cleaned ref at 64 characters and advises on what then differs.
  if (ref.trim() === "" || ref.length > 64) deferNow("a blank or very long ref");
  const inside = (call.repoDir ?? "") !== "";
  const where = { cwd: resolve(env.cwd, call.repoDir ?? ""), env: env.env };
  const root = inside ? requireRoot(where) : env.repoRoot;
  const named = repoNamer(host.assets, where);
  const repo = named(call.repo ?? "");
  const item = itemOf(ref, repo, host.assets, where, env);
  const label = item.number === undefined ? ref : undefined;
  requireNoPause(host.plansDir, ref, item.number, label, call.checkedPlan);
  const tip = item.number === undefined ? undefined : transferTip(where);
  const own = inside || (call.repo ?? "") === "" || repo === named("");
  return { root, repo, item, tip, where, own };
}

function itemLinkedIssues(rows: readonly SelectHost["rows"][number][], item: Item): string[] {
  const out = new Set<string>();
  for (const r of rows)
    if (Array.isArray(r["linked_issues"]) && typeof r["ref"] === "string" && item.names(r["ref"]))
      for (const x of r["linked_issues"]) if (typeof x === "string") out.add(x);
  return [...out];
}

function held(call: HeldCall, host: SelectHost, env: RoutingEnv, at: HeldItem): SelectHold {
  const { ref } = call;
  const inside = (call.repoDir ?? "") !== "";
  const { root, repo, item, own } = at;
  deferPlanChain(host.rows, at.tip, at.where);
  // No order matters between the two: only `rows` holds rounds.
  const rows = [...host.rows, ...host.unranked].map((row) => ({ row }));
  const hit = (ev: string) =>
    host.rows.some((r) => r["event"] === ev && String(r["base"]).trim().toLowerCase() === at.tip);
  const seen = { elsewhere: at.tip !== undefined && hit("implementation") && hit("review-round") };
  const elsewhere: Item["elsewhere"] = (row) => {
    const out = item.elsewhere(row);
    if (out !== undefined) seen.elsewhere = true;
    return out;
  };
  const { rounds, round, other } = scanItem(rows, false, { ...item, elsewhere });
  const { kind, external } = item.identity;
  requireSayableRounds(rounds.length > 0, kind, other);
  const advisories = round ? [`advisory: ${ref} (cap) current=distinct shadow=unresolved`] : [];
  const shadowed = round ? true : undefined;
  const scope = { ref, repo, own, checkout: inside ? root : undefined };
  const hold = capHold(rounds, host.assets, { ...env, repoRoot: root }, scope);
  // Past the hold, Python stamps `ref_shadow` on the row of a number it cannot verify.
  if (hold === undefined && external === "unverified") requireUnmarked(rounds.length);
  const roundRuns = rounds
    .map((e) => e.get("run_id"))
    .filter((id): id is string => typeof id === "string" && id !== "");
  const linkedIssues = itemLinkedIssues([...host.rows, ...host.unranked], item);
  return {
    hold,
    advisories,
    shadowed,
    roundRuns,
    linkedIssues,
    ...(seen.elsewhere ? { usedElsewhere: true } : {}),
  };
}

export function selectHold(
  call: HeldCall,
  host: SelectHost,
  env: RoutingEnv,
  at?: HeldItem,
): SelectHold {
  try {
    return held(call, host, env, at ?? heldItem(call, host, env));
  } catch (error) {
    return deferNow(error instanceof Error ? error.message : "the holds need Python");
  }
}
