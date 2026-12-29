// Cut 5 of the reviewer `select`: the plan pause and the review cap (`work_hold`, `dispatch_hold`).
// Identity admission is not modelled, so a row that could bring one of its holds defers.
import { dirname, join, resolve } from "node:path";

import { requireNoPause } from "../commands-dispatch/pause-check.ts";
import { budgetOptions, capped, type History, ON_CAP } from "../commands-dispatch/verdict-holds.ts";
import { type Scan, scanItem, selectAncestors } from "../commands-dispatch/verdict-state.ts";
import { CORRECTION_DISABLED, capAction, sameRun, truthy } from "../commands/review/entry.ts";
import { repoNamer, requireRoot } from "./record-identity.ts";
import type { SelectHost } from "./select-host.ts";
import {
  aliasAdvice,
  budgetRows,
  capMatcher,
  legacyFinal,
  legacyMarks,
  type NumberedHistory,
  numberedHistory,
  numberedHold,
} from "./select-numbered.ts";
import * as subject from "./select-subject.ts";
import {
  deferNow,
  capFlags,
  type GivenPlace,
  repeatedFlags,
  type RoutingEnv,
  type SelectContext,
} from "./types.ts";

export type HeldCall = {
  context?: SelectContext;
  rangeFinal?: boolean | undefined;
  rangeHead?: string | undefined;
  checkedPlan?: string;
  ref: string;
  repo?: string;
  repoDir?: string;
  /** Set for an escalation, which already runs in its checkout. Only printed commands read it. */
  given?: GivenPlace;
  /** The spelling an advisory names, when it is not `ref`. */
  advised?: string;
  trackedImplementer?: true;
  /** Count adjudicated rounds here; without it they defer to Python. */
  adjudicated?: true;
};

export type SelectHold = {
  /** The action line; Python prints the advisories, this, and nothing else. */
  hold?: string | undefined;
  /** The ref of the last round the item's cap counts. */
  recorded?: string | undefined;
  /** Printed first: before the report contract, and also before `hold`. */
  advisories: string[];
  /** The rows of the pick carry the advisory's mark. */
  shadowed?: true | undefined;
  /** A round of the pull request is spelled another way, which the advisory and the rows report. */
  aliased?: boolean;
  capMarks?: readonly string[];
  roundRuns?: readonly string[];
  linkedIssues?: readonly string[];
};

export type SelectCorrection = (
  rounds: Scan["rounds"],
  subject: { repo: string; ref: string },
  caps: Scan["rounds"],
  history?: History,
) => string | undefined | { reserved: true };

/** select does not verify a previous dispatch. Only an unbound final slot is open. */
function unclaimed(caps: Scan["rounds"]): boolean {
  const decision = caps.at(-1);
  if (decision === undefined) return false;
  if (!decision.has("worker_run")) return true;
  const run = decision.get("worker_run");
  if (typeof run !== "string" || run === "") deferNow("ambiguous final worker binding");
  return false;
}

function recordedCap(caps: Scan["rounds"]): Scan["rounds"][number] | undefined {
  const close = caps.find((row) => row.get("decision") === "close-and-redesign");
  if (close !== undefined) return close;
  return caps.findLast((row) => row.has("cap_v1")) ?? caps.at(-1);
}

type HeldRange = { final: boolean; head?: string | undefined } | undefined;

function requireLegacyRange(
  range: HeldRange,
  caps: Scan["rounds"],
  rounds: Scan["rounds"],
  decision: Scan["rounds"][number] | undefined,
  trackedImplementer: boolean,
): boolean {
  if (!range) return false;
  if (caps.some((row) => row.has("cap_v1"))) {
    if (!truthy(decision?.get("cap_v1"))) deferNow("review correction or range update");
    return false;
  }
  if (!rounds.some((row) => row.has("cap_decision")) || decision === undefined) return false;
  if (rounds.some((row) => row.get("cap_decision") === "close-and-redesign")) return true;
  const worker = decision.get("worker_run");
  if (typeof worker !== "string" || worker === "") return false;
  const final = rounds.find(
    (row) => truthy(row.get("cap_decision")) && sameRun(row.get("run_id"), worker),
  );
  if (final === undefined) return false;
  if (
    final.get("cap_decision") === "land" &&
    !trackedImplementer &&
    (range.head === undefined || range.head !== final.get("head"))
  )
    deferNow("review correction or range update");
  return true;
}

const correctionDisabled = (
  range: HeldRange,
  trackedImplementer: boolean,
  decision: Scan["rounds"][number] | undefined,
): boolean =>
  range?.final === true &&
  !trackedImplementer &&
  decision !== undefined &&
  truthy(decision.get("cap_v1"));

const savedCapAction = (
  actionArgs: { ref: string } & ReturnType<typeof repeatedFlags>,
  decision: Scan["rounds"][number],
  repo: string,
  checkout: string | undefined,
): string =>
  capAction(actionArgs, decision.get("ref"), repo, { on_cap: decision.get("decision") }, checkout);

function requireCapRows(caps: Scan["rounds"], range: HeldRange, ref: string): void {
  if (
    caps.some(
      (row) =>
        !ON_CAP.has(row.get("decision")) ||
        (range !== undefined && row.get("ref") !== ref) ||
        row.has("ref_shadow") ||
        row.has("amends") ||
        row.has("parent_digest"),
    )
  )
    deferNow("other rows name the pull request");
}

const openFinalSlot = (
  range: HeldRange,
  trackedImplementer: boolean,
  hasFinal: boolean,
  caps: Scan["rounds"],
): boolean => range?.final === true && !trackedImplementer && !hasFinal && unclaimed(caps);

function policyOptions(host: SelectHost, env: RoutingEnv, own: boolean) {
  return budgetOptions(host.assets, env, own, (file) => {
    const read = host.journal.readFile(join(env.repoRoot, file));
    if (read.kind === "dangling") return deferNow("dangling policy");
    return read.kind === "file" ? read.bytes : undefined;
  });
}

/** The action line when the ref's rounds use up its cap; `own` reads the repository's policy. */
function capHold(
  rounds: Scan["rounds"],
  caps: Scan["rounds"],
  host: SelectHost,
  env: RoutingEnv,
  {
    ref,
    repo,
    own,
    checkout,
    range,
    current_harness,
    assets,
    catalog,
    ledger,
    correction,
    history,
    trackedImplementer,
  }: {
    current_harness: string;
    assets: string | undefined;
    catalog: string | undefined;
    ledger: string | undefined;
    ref: string;
    repo: string;
    own: boolean;
    checkout: string | undefined;
    range: HeldRange;
    correction: SelectCorrection | undefined;
    history: History;
    trackedImplementer: boolean;
  },
): string | undefined {
  if (range?.final !== true && caps.length === 0 && rounds.length === 0) return undefined;
  requireCapRows(caps, range, ref);
  const options = policyOptions(host, env, own);
  const decision = recordedCap(caps);
  const actionArgs = { ref, current_harness, assets, catalog, ledger };
  if (decision !== undefined && decision.get("decision") !== "final-review")
    return savedCapAction(actionArgs, decision, repo, checkout);
  const budget = budgetRows(rounds, ref);
  const corrected = correction?.(budget, { repo, ref }, caps, history);
  if (typeof corrected === "object") return undefined;
  if (corrected !== undefined) return corrected;
  if (correctionDisabled(range, trackedImplementer, decision)) return CORRECTION_DISABLED;
  const hasFinal = requireLegacyRange(range, caps, rounds, decision, trackedImplementer);
  const reached = capped(budget, { repo, ref }, options, history);
  if (openFinalSlot(range, trackedImplementer, hasFinal, caps)) return undefined;
  if (decision !== undefined) return savedCapAction(actionArgs, decision, repo, checkout);
  if (!reached && range?.final !== true) return undefined;
  if (!ON_CAP.has(options.on_cap)) deferNow("on_cap needs Python");
  const canonical = rounds.at(-1)?.get("ref") ?? ref;
  return capAction(actionArgs, canonical, repo, { on_cap: options.on_cap }, checkout);
}

function requireSayableRounds(own: boolean, kind: unknown, other: boolean): void {
  if (other) deferNow("another repository's row has an advisory of its own");
  if (own && kind === "unverified") deferNow("an unverified number's own rounds print an advisory");
}

/** Past the hold, Python stamps `ref_shadow` on the row of a number it cannot verify. An escalation
 * marks its own rows. */
function requireUnmarked(rounds: Scan["rounds"], external: unknown, escalating: boolean): void {
  if (rounds.length > 0 && external === "unverified" && !escalating)
    deferNow("an unverified number's own rounds mark the row");
}

function lastRef(rounds: Scan["rounds"]): string | undefined {
  const ref = rounds.at(-1)?.get("ref");
  return typeof ref === "string" ? ref : undefined;
}

/** What a hold reads of the call before any ledger row: it only defers. */
export type HeldItem = {
  root: string;
  repo: string;
  item: subject.Item;
  /** `transferTip` of the call's checkout, for a forge claim. */
  tip: string | undefined;
  ancestors: ReturnType<typeof selectAncestors>;
  /** Python reads the repository policy only for its own repository or a named checkout. */
  own: boolean;
};

/** Whether the call was given the checkout it reads. */
const inCheckout = (call: HeldCall): boolean =>
  (call.repoDir ?? "") !== "" || call.given?.checkout !== undefined;

export function heldItem(
  call: HeldCall,
  host: Pick<SelectHost, "assets" | "plansDir" | "journal">,
  env: RoutingEnv,
  checkoutUnwatched = false,
): HeldItem {
  const { ref } = call;
  // Python cuts a cleaned ref at 64 characters and advises on what then differs.
  if (ref.trim() === "" || ref.length > 64) deferNow("a blank or very long ref");
  const inside = (call.repoDir ?? "") !== "";
  const where = { cwd: resolve(env.cwd, call.repoDir ?? ""), env: env.env };
  const root = inside ? requireRoot(where) : env.repoRoot;
  const named = repoNamer(host.assets, where);
  const repo = named(call.repo ?? "");
  let tip: string | undefined;
  const ancestors = selectAncestors(
    inside ? { ...where, cwd: root } : where,
    host.assets,
    () => tip,
    host.journal,
  );
  host.journal.addCheck(ancestors.unchanged);
  const item = subject.itemOf(
    ref,
    repo,
    host.assets,
    where,
    env,
    ancestors.evidence,
    call.given?.checkout !== undefined,
  );
  const local = item.number === undefined && item.claimItem === undefined;
  const label = local ? ref : undefined;
  requireNoPause(host.plansDir, ref, item.number, label, call.checkedPlan, host.journal);
  tip = local ? undefined : subject.transferTip(where);
  const implicitRepo = (call.repo ?? "") === "";
  const own = inCheckout(call) || implicitRepo || repo === named("");
  // A cap can verify the snapshot even when the checkout watch blocked writes.
  if (checkoutUnwatched && item.identity.kind !== "pr") {
    if (implicitRepo) host.journal.addCheck(() => named("") === repo);
    else if (!inside) host.journal.addCheck(() => (repo === named("")) === own);
  }
  return { root, repo, item, tip, ancestors, own };
}

function itemLinkedIssues(
  rows: readonly SelectHost["rows"][number][],
  item: subject.Item,
): string[] {
  const out = new Set<string>();
  for (const r of rows)
    if (Array.isArray(r["linked_issues"]) && typeof r["ref"] === "string" && item.names(r["ref"]))
      for (const x of r["linked_issues"]) if (typeof x === "string") out.add(x);
  return [...out];
}

/** The rows of the item only a tracked `select` without a range reads. */
function provenRows(call: HeldCall, item: subject.Item) {
  const tracked = call.adjudicated === true && call.rangeFinal === undefined;
  const numbered = tracked ? numberedHistory(item) : undefined;
  const localCap =
    tracked && item.identity.kind === "local" && item.identity["external"] === undefined;
  return { numbered, localCap };
}

function numberedHeld(
  numbered: NumberedHistory | undefined,
  mixed: boolean,
  call: HeldCall,
  host: SelectHost,
  env: RoutingEnv,
  { repo, item }: HeldItem,
): SelectHold | undefined {
  if (numbered === undefined || (!numbered.capped && numbered.slots.size === 0)) return undefined;
  if (mixed || numbered.flattenedWork) deferNow("other rows name the pull request");
  const { ref } = call;
  const capMarks = Array.from(numbered.marks);
  const hold = numberedHold(numbered, host, env, {
    args: { ref, ...repeatedFlags(call.context) },
    repo,
    repoDir: call.given?.checkout ?? call.repoDir ?? "",
    ledger: call.given?.ledger ?? join(dirname(host.plansDir), "ledger.jsonl"),
    identityOnly: call.given !== undefined,
  });
  return {
    hold,
    advisories:
      hold === undefined ? [`advisory: ${ref} (cap) current=${capMarks[0]} shadow=unresolved`] : [],
    capMarks,
    roundRuns: Array.from(numbered.slots.keys()),
    linkedIssues: itemLinkedIssues([...host.rows, ...host.unranked], item),
  };
}

function held(
  call: HeldCall,
  host: SelectHost,
  env: RoutingEnv,
  at: HeldItem,
  correction: SelectCorrection | undefined,
): SelectHold {
  const { ref } = call;
  const { root, repo, item, own } = at;
  subject.requireClaimHistory(item, host.rows, call.rangeFinal);
  subject.deferPlanChain(host.rows, at.tip, at.ancestors.within);
  // No order matters between the two: only `rows` holds rounds.
  const rows = [...host.rows, ...host.unranked].map((row) => ({ row }));
  const caps: Scan["rounds"] = [];
  const hasRange = call.rangeFinal !== undefined;
  const { numbered, localCap } = provenRows(call, item);
  const legacy = legacyFinal(item, call.rangeFinal === true, env);
  const { rounds, round, other } = scanItem(
    "select",
    rows,
    false,
    call.trackedImplementer ? { ...item, trackedImplementer: true } : item,
    item.identity.kind === "pr" || localCap || legacy ? caps : undefined,
    false,
    undefined,
    capMatcher(item, localCap, !hasRange, legacy),
    numbered?.take,
  );
  if (!at.ancestors.unchanged()) deferNow("Git ancestry changed during select");
  const proven = numberedHeld(numbered, rounds.length > 0 || round || other, call, host, env, at);
  if (proven !== undefined) return proven;
  const { kind, external } = item.identity;
  requireSayableRounds(rounds.length > 0, kind, other);
  const aliases = aliasAdvice(
    rounds.map((entry) => entry.get("ref")),
    item,
    round,
  );
  const advisories = round
    ? [`advisory: ${call.advised ?? ref} (cap) current=distinct shadow=unresolved`]
    : [...aliases];
  const marks = legacyMarks(legacy, caps, rounds, round, advisories, ref);
  const scope = {
    ref,
    repo,
    own,
    range: hasRange ? { final: call.rangeFinal === true, head: call.rangeHead } : undefined,
    ...capFlags(call, env.ledgerPath),
    checkout: inCheckout(call) ? root : undefined,
    correction,
    history: call.adjudicated ? () => host.rows : undefined,
    trackedImplementer: call.trackedImplementer === true,
  };
  const hold = capHold(rounds, caps, host, { ...env, repoRoot: root }, scope);
  if (hold === undefined) requireUnmarked(rounds, external, call.given !== undefined);
  const roundRuns = rounds
    .map((e) => e.get("run_id"))
    .filter((id): id is string => typeof id === "string" && id !== "");
  const linkedIssues = itemLinkedIssues([...host.rows, ...host.unranked], item);
  return {
    hold,
    recorded: lastRef(rounds),
    advisories,
    shadowed: round ? true : undefined,
    ...marks,
    aliased: aliases.length > 0,
    roundRuns,
    linkedIssues,
  };
}

export function selectHold(
  call: HeldCall,
  host: SelectHost,
  env: RoutingEnv,
  at?: HeldItem,
  correction?: SelectCorrection,
): SelectHold {
  try {
    const item = at ?? heldItem(call, host, env);
    item.ancestors.setObjectCandidates(() =>
      subject.candidateObjectOids([...host.rows, ...host.unranked], item.item, item.repo),
    );
    return held(call, host, env, item, correction);
  } catch (error) {
    return deferNow(error instanceof Error ? error.message : "the holds need Python");
  }
}
