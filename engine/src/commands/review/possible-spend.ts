import { strip } from "../../core/yaml.ts";
import { cleanRef } from "../../projection/clean-ref.ts";
import { isList } from "../landing/forge/py-json.ts";
import { pyEq, pyTruthy } from "../landing/forge/py-value.ts";
import { aliasRepo } from "../landing/identity.ts";
import { runKey } from "../shared/run-id.ts";
import { capRefKey } from "./review-rows.ts";
import type { classifySubject } from "./subject-identity.ts";

type Full = ReturnType<typeof classifySubject>;
type Keys =
  | "row"
  | "position"
  | "digest"
  | "relation"
  | "reason"
  | "prefix"
  | "linked"
  | "linkedOnly";
type Item = Pick<Full["rows"][number], Keys>;
type Subject = Pick<Full, "raw" | "project" | "aliases"> & { readonly rows: readonly Item[] };
type CountMode = "patch" | "review";
type Options = {
  roundCounting?: CountMode;
  spendLimit?: number;
  linkedIssueHasPossibleBlockers?: boolean;
};
const blockingResults = new Set(["findings", "blocking", "blocked", "fail", "failed", "redesign"]);
const specificOutcomes = new Set(["no_candidate", "outside_no_locality", "contradictory"]);
const nonempty = (value: unknown) =>
  typeof value === "string" && value !== "" ? value : undefined;

function identityHold(item: Item, project: Subject["project"]) {
  if (item.relation === "distinct") return undefined;
  if (project === undefined) return "missing_project" as const;
  if (item.reason === "label_conflict") return "label_conflict" as const;
  if (item.reason === "move") return "move_hold" as const;
  return undefined;
}

function candidate(item: Item, order: number, project: Subject["project"]) {
  const { row } = item;
  const event = row.get("event");
  const hold = identityHold(item, project);
  // Identity holds and truncated spelling take precedence over a scoped edge.
  const edge = hold === undefined && !item.prefix ? item.linked : undefined;
  const relation = edge ?? item.relation;
  const outcome =
    hold ?? (edge === undefined && specificOutcomes.has(item.reason) ? item.reason : relation);
  const cap = nonempty(row.get("cap_decision")) !== undefined;
  const linked = edge !== undefined || item.linkedOnly;
  const findings = row.get("findings");
  const blocking =
    row.get("blocking") === true ||
    blockingResults.has(nonempty(row.get("result"))?.toLowerCase() ?? "") ||
    (isList(findings) && findings.length > 0);
  return { item, order, event, hold, relation, outcome, linked, cap, blocking };
}
type Candidate = ReturnType<typeof candidate>;

function duplicateConflicts(rows: readonly Candidate[]) {
  const first = new Map<string, string>();
  const conflicts = new Set<string>();
  for (const { item, outcome } of rows) {
    const { digest } = item;
    const previous = first.get(digest);
    if (previous === undefined) first.set(digest, outcome);
    else if (previous !== outcome) conflicts.add(digest);
  }
  return conflicts;
}

function isLegacyHit(subject: Subject, refKey: string | undefined, item: Item) {
  const rawProject = item.row.get("repo");
  const entryProject =
    typeof rawProject === "string" && strip(rawProject) !== "" ? rawProject : null;
  const rowProject =
    entryProject === null ? undefined : (aliasRepo(entryProject, subject.aliases) ?? undefined);
  return rowProject === subject.project && capRefKey(item.row.get("ref")) === refKey;
}

function round(
  row: Candidate,
  conflicts: ReadonlySet<string>,
  subject: Subject,
  refKey: string | undefined,
) {
  const raw = row.item.row;
  const unresolved = row.relation === "unresolved" || conflicts.has(row.item.digest);
  return {
    ...row,
    unresolved,
    legacyHit: unresolved ? isLegacyHit(subject, refKey, row.item) : false,
    run: runKey(raw.get("run_id")),
    amendment: nonempty(raw.get("amendment_of")) ?? nonempty(raw.get("amends")),
    patchId: nonempty(raw.get("patch_id")) ?? nonempty(raw.get("budget_key")),
    preservedFrom: nonempty(raw.get("preserved_from")),
    charge: pyEq(raw.get("charge_v1"), 1),
  };
}
type Round = ReturnType<typeof round>;
type Slot = { first: Round; latest: Round; members: Round[]; parent?: Slot };

function root(start: Slot): Slot {
  let slot = start;
  while (slot.parent !== undefined) slot = slot.parent;
  return slot;
}
const earlier = (a: Slot, b: Slot) => a.first.order - b.first.order;

function append(slot: Slot, row: Round) {
  slot.members.push(row);
  if (row.order < slot.first.order) slot.first = row;
  if (row.order >= slot.latest.order) slot.latest = row;
}

function slotIndex(slots: Slot[]) {
  const byDigest = new Map<string, Slot>();
  const byRun = new Map<string, Slot>();
  const children = new Map<string, Slot[]>();
  function touched({ item: { digest }, run, amendment }: Round) {
    const hits = new Set<Slot>();
    const parent = amendment === undefined ? undefined : byDigest.get(amendment);
    const sameRun = run === undefined ? undefined : byRun.get(run);
    for (const slot of [byDigest.get(digest), parent, sameRun])
      if (slot !== undefined) hits.add(root(slot));
    for (const slot of children.get(digest) ?? []) hits.add(root(slot));
    return [...hits];
  }
  function add(row: Round) {
    const { item, run, amendment } = row;
    const [first, ...others] = touched(row).sort(earlier);
    const slot = first ?? { first: row, latest: row, members: [] };
    if (first === undefined) slots.push(slot);
    for (const other of others) {
      for (const member of other.members) append(slot, member);
      other.members.length = 0;
      other.parent = slot;
    }
    append(slot, row);
    byDigest.set(item.digest, slot);
    if (run !== undefined) byRun.set(run, slot);
    if (amendment !== undefined) {
      const prior = children.get(amendment);
      if (prior === undefined) children.set(amendment, [slot]);
      else prior.push(slot);
    }
  }
  return { touched, add };
}

function reviewSlots(rounds: readonly Round[]) {
  const slots: Slot[] = [];
  const proven = slotIndex(slots);
  const uncertain = slotIndex(slots);
  let conflictingLinks = false;
  for (const row of rounds) if (!row.unresolved) proven.add(row);
  for (const row of rounds) {
    if (!row.unresolved) continue;
    const hits = proven.touched(row);
    if (hits.length === 0) uncertain.add(row);
    // An uncertain link taints each proven slot it touches without joining their indexes.
    else for (const hit of hits) append(hit, row);
    conflictingLinks ||= hits.length > 1;
  }
  return { slots: slots.filter((s) => s.parent === undefined).sort(earlier), conflictingLinks };
}

function slotView({ first, latest, members }: Slot) {
  const digests = new Set<string>();
  const uncertainDigests = new Set<string>();
  let ordinary = false;
  let legacyHit = false;
  for (const row of members) {
    digests.add(row.item.digest);
    if (row.unresolved) {
      uncertainDigests.add(row.item.digest);
      legacyHit ||= row.legacyHit;
    }
    ordinary ||= !row.cap;
  }
  return {
    firstPosition: first.item.position,
    latest: latest.item,
    patchId: latest.patchId,
    preservedFrom: latest.preservedFrom,
    charge: latest.charge,
    digests: [...digests],
    uncertainDigests: [...uncertainDigests],
    ordinary,
    unresolved: uncertainDigests.size > 0,
    legacyHit,
  };
}

type SpendSlot = ReturnType<typeof slotView>;
function count(
  slots: readonly SpendSlot[],
  mode: CountMode,
  include: (slot: SpendSlot) => boolean,
  breakUncertain: boolean,
) {
  let spend = 0;
  let previous: string | undefined;
  for (const slot of slots) {
    if (!slot.ordinary || (slot.unresolved && !include(slot))) continue;
    // Force the charge and clear patch adjacency even when an uncertain row records a patch.
    const patch = breakUncertain && slot.unresolved ? undefined : slot.patchId;
    const adjacent =
      previous !== undefined && (patch === previous || slot.preservedFrom === previous);
    if (mode === "review" || slot.charge || patch === undefined || !adjacent) spend++;
    previous = patch;
  }
  return spend;
}

function* rowReasons(rows: readonly Candidate[]) {
  for (const { item, relation, event, linked, cap, blocking, hold } of rows) {
    if (relation === "distinct") continue;
    const flags = (...keys: string[]) => keys.some((key) => pyTruthy(item.row.get(key)));
    const capEvent = event === "review-cap";
    const pinnedRange =
      capEvent &&
      typeof item.row.get("base") === "string" &&
      typeof item.row.get("head") === "string";
    if (!linked && (capEvent || cap)) yield "cap_decision" as const;
    if (pinnedRange || flags("pin", "pinned")) yield "pin" as const;
    if (blocking) yield "possible_blocker" as const;
    if (flags("disputed_authorship", "author_conflict")) yield "author_conflict" as const;
    if (flags("obligation", "disappearing_obligation", "obligations")) yield "obligation" as const;
    if (hold !== undefined) yield hold;
  }
}

type RowReason = ReturnType<typeof rowReasons> extends Iterable<infer Reason> ? Reason : never;
type SpendReason =
  | RowReason
  | "possible_spend_at_limit"
  | "conflicting_slot_link"
  | "duplicate_digest_conflict";
type PossibleSpend = {
  possibleSpend: number;
  provenSpend: number;
  lowerDisplayCount: number;
  spendLimit: number;
  controllingReasons: readonly SpendReason[];
  slots: readonly SpendSlot[];
  provenDigests: readonly string[];
  unresolvedSlotDigests: ReadonlySet<string>;
  conflictingDigests: ReadonlySet<string>;
};

/** Project spend from pre-classified rows without implicit record-layout narrowing. */
export function possibleReviewSpendRows(subject: Subject, options: Options = {}): PossibleSpend {
  const {
    roundCounting = "patch",
    spendLimit = 2,
    linkedIssueHasPossibleBlockers = false,
  } = options;
  const rows = subject.rows.map((item, order) => candidate(item, order, subject.project));
  const conflicts = duplicateConflicts(rows);
  const refKey = capRefKey(cleanRef(subject.raw) ?? "item");
  const rounds = rows
    .filter((r) => r.event === "review-round" && r.relation !== "distinct" && !r.linked)
    .map((r) => round(r, conflicts, subject, refKey));
  const { slots: groups, conflictingLinks } = reviewSlots(rounds);
  const slots = groups.map(slotView);
  const possibleSpend = count(slots, roundCounting, () => true, true);
  const provenSpend = count(slots, roundCounting, () => false, false);
  const lowerDisplayCount = count(slots, roundCounting, (slot) => slot.legacyHit, false);
  const linkedBlocker =
    linkedIssueHasPossibleBlockers || rows.some((r) => r.item.linked !== undefined && r.blocking);
  const signals = [
    possibleSpend >= spendLimit ? "possible_spend_at_limit" : undefined,
    conflictingLinks ? "conflicting_slot_link" : undefined,
    conflicts.size ? "duplicate_digest_conflict" : undefined,
    linkedBlocker ? "possible_blocker" : undefined,
    ...rowReasons(rows),
  ] as const;
  const controllingReasons = [...new Set(signals.filter((reason) => reason !== undefined))];
  const provenDigests = slots.flatMap((slot) => (slot.unresolved ? [] : slot.digests));
  const unresolvedSlotDigests = new Set(
    slots.flatMap((slot) => (slot.unresolved ? slot.digests : [])),
  );
  return {
    possibleSpend,
    provenSpend,
    lowerDisplayCount,
    spendLimit,
    controllingReasons,
    slots,
    provenDigests,
    unresolvedSlotDigests,
    conflictingDigests: conflicts,
  };
}

/** Project spend from one acquired snapshot. Proven digests still require review qualification. */
export function possibleReviewSpend(subject: Full, options: Options = {}): PossibleSpend {
  const rows: Item[] = subject.rows.map((r) => ({
    row: r.row,
    position: r.position,
    digest: r.digest,
    relation: r.relation,
    reason: r.reason,
    prefix: r.prefix,
    linked: r.linked,
    linkedOnly: r.linkedOnly,
  }));
  return possibleReviewSpendRows(
    { raw: subject.raw, project: subject.project, aliases: subject.aliases, rows },
    options,
  );
}
