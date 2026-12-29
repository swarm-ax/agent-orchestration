import { shellQuote } from "../commands-dispatch/pycompat.ts";
import { budgetOptions, type capped } from "../commands-dispatch/verdict-holds.ts";
import {
  aliasRepo,
  CONTROLS,
  hasParentLink,
  sameIdentity,
  wellFormedShadow,
} from "../commands-dispatch/verdict-subject.ts";
import type { LandArgs } from "../commands/landing/command.ts";
import { capCommand, capRefKey, runKey } from "../commands/review/entry.ts";
import {
  ambiguousPath,
  parseGithubForge,
  plainLocal,
  refMatchesForge,
  safeShortLabel,
} from "../host/other-identity.ts";
import { sameSelectionCap, selectionNotice } from "../host/other-items.ts";
import type { SelectHost } from "./select-host.ts";
import type { Item } from "./select-subject.ts";
import { deferNow, type RoutingEnv } from "./types.ts";

type Row = Record<string, unknown>;
type Rounds = Array<Parameters<typeof capped>[0][number]>;
type Slot = { latest: Row; ordinary: boolean; legacy: boolean };

export type NumberedHistory = {
  take: (row: Row) => "guarded" | "skip" | undefined;
  slots: Map<string, Slot>;
  marks: Set<string>;
  capped: boolean;
  flattenedWork: boolean;
};

const text = (value: unknown): string => (typeof value === "string" ? value : "");
const optionalText = (value: unknown): boolean => value === undefined || typeof value === "string";
const WORK = new Set<unknown>(["select-receipt", "select", "dispatch-check"]);

function flattenedLabel(value: unknown): boolean {
  const label = text(value).toLowerCase();
  return (
    label.startsWith("https:-") ||
    label.startsWith("http:-") ||
    (label.startsWith("github.com-") && label.includes("#") && !label.includes("/"))
  );
}

function plainReview(row: Row): boolean {
  return (
    !hasParentLink(row) &&
    !CONTROLS.some((field) => field !== "cap_decision" && Boolean(row[field])) &&
    (row["role"] === undefined || row["role"] === "reviewer" || row["role"] === "implementer") &&
    (row["ref_shadow"] === undefined || wellFormedShadow(row["ref_shadow"])) &&
    ["cap_decision", "patch_id", "budget_key", "preserved_from"].every((f) =>
      optionalText(row[f]),
    ) &&
    [undefined, 0, 1].some((charge) => row["charge_v1"] === charge)
  );
}

function provenLabel(row: Row, number: string): boolean {
  const fact = parseGithubForge(row["ref_identity"]);
  if (fact?.kind !== "pr" || fact.itemId !== number || ambiguousPath(fact.repoPath)) return false;
  const label = row["ref"];
  const canonical = `github.com/${fact.repoPath}#${number}`;
  return safeShortLabel(label) && refMatchesForge(label, canonical, fact.repoPath, fact);
}

export function numberedHistory(item: Item): NumberedHistory | undefined {
  const { ref, repo, number, identity, aliases = new Map<string, string>() } = item;
  if (number === undefined || number === "0") return undefined;
  if (ref !== number && ref !== `#${number}`) return undefined;
  if (identity["kind"] !== "unverified" || identity["claim"] !== "") return undefined;
  const slots = new Map<string, Slot>();
  const marks = new Set<string>();
  const project = (name: unknown): string | undefined => aliasRepo(name, aliases) ?? undefined;

  const unrelated = (row: Row): boolean =>
    row["ref_identity"] === undefined &&
    row["event"] !== "implementation" &&
    selectionNotice(row) === false &&
    plainLocal(text(row["ref"])) &&
    project(row["repo"]) !== undefined &&
    project(row["repo"]) !== repo;

  const history: NumberedHistory = {
    slots,
    marks,
    capped: false,
    flattenedWork: false,
    take(row) {
      if (WORK.has(row["event"]) && flattenedLabel(row["ref"])) history.flattenedWork = true;
      if (unrelated(row)) return "skip";
      const round = row["event"] === "review-round";
      if (!round && row["event"] !== "review-cap") return undefined;
      if (project(row["repo"]) !== repo || !plainReview(row) || !provenLabel(row, number))
        return undefined;
      const decided = text(row["cap_decision"]) !== "";
      if (!round) {
        if (row["role"] === "reviewer" || text(row["decision"]) === "") return undefined;
        history.capped = true;
        return "guarded";
      }
      const run = runKey(row["run_id"]);
      if (run === undefined) return undefined;
      const legacy = capRefKey(row["ref"]) === capRefKey(ref);
      const slot = slots.get(run);
      slots.set(run, {
        latest: row,
        ordinary: slot?.ordinary === true || !decided,
        legacy: slot?.legacy === true || legacy,
      });
      history.capped ||= decided;
      marks.add(legacy ? "same" : "distinct");
      return "guarded";
    },
  };
  return history;
}

function displayedRounds(slots: readonly Slot[], counting: "patch" | "review"): number {
  let previous = "";
  let count = 0;
  for (const { latest } of slots) {
    const patch = text(latest["patch_id"]) || text(latest["budget_key"]);
    const kept = text(latest["preserved_from"]);
    const fresh = patch !== previous && kept !== previous;
    if (counting === "review" || latest["charge_v1"] === 1 || !previous || !patch || fresh) count++;
    previous = patch;
  }
  return count;
}

export function numberedHold(
  history: NumberedHistory,
  host: SelectHost,
  env: RoutingEnv,
  call: { args: LandArgs; repo: string; repoDir: string; ledger: string; identityOnly?: boolean },
): string | undefined {
  const options = budgetOptions(host.assets, env, false, () => undefined);
  const ordinary = Array.from(history.slots.values()).filter((slot) => slot.ordinary);
  const legacy = ordinary.filter((slot) => slot.legacy);
  const last = legacy.at(-1);
  if (
    // `escalate` always sends the reader to the identity.
    call.identityOnly !== true &&
    !history.capped &&
    last !== undefined &&
    displayedRounds(legacy, options.round_counting) >= options.max_rounds
  )
    return `run ${capCommand(call.args, last.latest["ref"], call.repo, call.repoDir)}`;
  if (!history.capped && ordinary.length < options.max_rounds) return undefined;
  const command = ["orch.py", "correct-identity", "--repo-dir", call.repoDir || "."];
  const inspect = [...command, "--ledger", call.ledger, "--dry-run"].map(shellQuote).join(" ");
  return `hold review; inspect identity with ${inspect}`;
}

/** Python's advisory about a counted round spelled under another cap key than the call's ref. It
 * names the proven pull request by its canonical ref, however the call spells it. */
export function aliasAdvice(
  labels: readonly unknown[],
  { ref, identity }: Item,
  foreign: boolean,
): string[] {
  if (identity["kind"] !== "pr") return [];
  if (labels.every((label) => capRefKey(label) === capRefKey(ref))) return [];
  if (foreign) deferNow("another repository's round beside another spelling of the ref");
  const canonical = `github.com/${text(identity["repo_path"])}#${text(identity["item_id"])}`;
  return [`advisory: ${canonical} (cap) current=distinct shadow=same`];
}

const isForge = (ref: string): boolean =>
  ref.startsWith("github.com/") || ref.startsWith("https://github.com/");

// scanItem admits only raw and cleaned spellings for a verified PR. Preserve the last label
// for capAction and leave repeated or missing runs to Python's history reconciliation.
export function budgetRows(rounds: Rounds, ref: string): Rounds {
  if (!isForge(ref) || new Set(rounds.map((row) => row.get("ref"))).size < 2) return rounds;
  // An adjudication is bound to the ref its round recorded.
  if (rounds.some((row) => row.has("adjudication_ids"))) return rounds;
  const seen = new Set<string>();
  for (const row of rounds) {
    const run = row.get("run_id");
    if (typeof run !== "string" || run === "" || seen.has(run)) return rounds;
    seen.add(run);
  }
  return rounds.map((row) => new Map(row).set("ref", ref));
}

function sameLocalCap(row: Row, { repo, ref, identity }: Item): boolean {
  return (
    row["repo"] === repo &&
    row["ref"] === ref &&
    row["role"] !== "reviewer" &&
    text(row["decision"]) !== "" &&
    plainReview(row) &&
    sameIdentity(row["ref_identity"], identity)
  );
}

// A PR-N label has local identity with an unverified external number. Only the exact,
// unadorned legacy decision is known to match with a single unresolved shadow mark.
const LEGACY_FIELDS = new Set("event repo ref decision base head cycle ts worker_run".split(" "));

export function legacyFinal(item: Item, final: boolean, env: RoutingEnv): boolean {
  return (
    final &&
    env.queryFiles?.ranged === true &&
    item.identity.kind === "local" &&
    item.identity["external"] === "unverified"
  );
}

export function capMatcher(item: Item, localCap: boolean, unranged: boolean, legacy = false) {
  const { repo, ref, identity } = item;
  return (row: Row): boolean => {
    if (legacy)
      return (
        row["repo"] === repo &&
        row["ref"] === ref &&
        row["decision"] === "final-review" &&
        Object.keys(row).every((key) => LEGACY_FIELDS.has(key))
      );
    return localCap
      ? sameLocalCap(row, item)
      : sameSelectionCap(row, { repo, ref, identity }, unranged);
  };
}

export function legacyMarks(
  legacy: boolean,
  caps: Rounds,
  rounds: Rounds,
  round: boolean,
  advisories: string[],
  ref: string,
): { capMarks?: string[] } {
  if (!legacy || caps.length === 0) return {};
  if (round || rounds.length || caps.length !== 1) deferNow("other rows name the pull request");
  advisories.push(`advisory: ${ref} (cap) current=same shadow=unresolved`);
  return { capMarks: ["same"] };
}
