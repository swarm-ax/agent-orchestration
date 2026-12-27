// The update review that lets a capped fix land on a moved base: `_accepted_update`
// (orch_review_cap.py), with `same_family_allowed` and `explicit_cross_family` (orch_review_policy).
// The identity snapshot's admission (`_refs.shadow_match`) and the shadow router's
// `observe_decision` are hooks: they belong to the identity layer that retires, and their adapters
// answer `admitted` and do nothing. `selected_review` and the scope rows `reviewer_complexity` reads
// are hooks too. An unreadable catalog defers, as `loadCatalog` does.
import { pyRepr } from "../../core/entry.ts";
import type { YamlMap } from "../../core/yaml.ts";
import {
  discovery,
  reviewOffers,
  families,
  family,
  loadCatalog,
  resolveImplementer,
  reviewerFloor,
  usableModels,
} from "../../reviewer-selection/entry.ts";
import type { DiscoveryOptions, Now } from "../../reviewer-selection/entry.ts";
import { PyValueError } from "../landing/forge/errors.ts";
import { ledgerRefKey } from "./ledger-fields.ts";
import { isMap, truthy } from "./projection.ts";
import type { Row } from "./projection.ts";
import { qualifyingReview } from "./qualifying.ts";
import { Defer, isAscii } from "./report-text.ts";
import { need, pyEquals, PythonRaises } from "./values.ts";

/** `value in (True, "strict")`, where `1 == True`. */
const strictOrTrue = (value: unknown): boolean => value === "strict" || pyEquals(value, true);

/** `explicit_cross_family(policy)`: the policy's own Review-options require another family. */
export function explicitCrossFamily(parsed: Row): boolean {
  const options = parsed["Review-options"];
  return strictOrTrue(isMap(options) ? options.cross_family_high_risk : undefined);
}

/** `same_family_allowed(required, options, explicit, families, family, usable_families=)`. */
export function sameFamilyAllowed(
  required: unknown,
  options: Row,
  explicit: boolean,
  offered: ReadonlySet<string>,
  author: string | undefined,
  usable?: ReadonlySet<string>,
): boolean {
  if (!truthy(required)) return true;
  if (strictOrTrue(need(options, "scoped_cross_family_requirement"))) return false;
  const only = (names: ReadonlySet<string>) =>
    names.size === 1 && author !== undefined && names.has(author);
  if (need(options, "cross_family_high_risk") === "strict") return only(offered);
  if (!explicit) return true;
  const active = usable ?? offered;
  return only(active) || (offered.size > 0 && [...active].every((name) => name === author));
}

/** What `_accepted_update` reads from the command, its preflight and its landing policy. */
export interface UpdateInput {
  readonly rounds: readonly Row[];
  readonly final: Row;
  /** The moved range the update must have reviewed. */
  readonly base: string;
  readonly head: string;
  /** `preflight.item is not None`: a forge item's rows keep their ref as recorded. */
  readonly item: boolean;
  readonly ref: unknown;
  readonly repo: unknown;
  readonly ledgerPath: unknown;
  readonly required: unknown;
  /** `_opt_str(a, "risk")`. */
  readonly risk: unknown;
  readonly discovery: DiscoveryOptions;
  /** `policy.assets`: the asset view. */
  readonly assets: YamlMap;
  readonly options: Row;
  /** `policy.parsed`: the repository's landing policy. */
  readonly parsed: Row;
  readonly now: Now;
  readonly catalogPath: string;
  readonly assetsPath: string;
}

/** The hooks `_accepted_update` calls. */
export interface UpdatePorts {
  /** `_refs.shadow_match(row, admitted, "cap-update", repo, aliases=)`. */
  readonly shadowMatch: (row: Row, admitted: boolean) => boolean;
  /** `selected_review(path, aliases, row, final, root, a, assets, options, required=)`. */
  readonly selectedReview: (row: Row, final: Row) => boolean;
  /** The selection rows `_scope_receipts` gives `reviewer_complexity` for the policy's scope. */
  readonly scopeRows: () => readonly YamlMap[];
  /** `observe_decision(core, "cap-update", active_allow=...)`. */
  readonly observeDecision: (allow: boolean) => void;
}

/** A full-rebase land row for the moved range, that its ref and selection admit. */
function candidate(row: Row, input: UpdateInput, ports: UpdatePorts): boolean {
  if (row.full_rebase !== true || row.cap_decision !== "land") return false;
  if (!pyEquals(row.base, input.base) || !pyEquals(row.head, input.head)) return false;
  const ref = need(row, "ref");
  const admitted = pyEquals(input.item ? ref : ledgerRefKey(ref), input.ref);
  return ports.shadowMatch(row, admitted) && ports.selectedReview(row, input.final);
}

/** The catalog model of the update's implementer. */
function implementerModel(row: Row, catalog: ReturnType<typeof loadCatalog>) {
  const implementer = need(row, "implementer");
  // `implementer_spellings` strips it first.
  if (typeof implementer !== "string")
    throw new PythonRaises("the update's implementer is not text", "AttributeError");
  const author = resolveImplementer(catalog, implementer);
  if (author !== undefined) return author;
  if (!isAscii(implementer)) throw new Defer("repr of an implementer outside ASCII");
  const rule = "in the catalog and run orch.py check";
  throw new PyValueError(`restore model ${pyRepr(implementer)} ${rule}`);
}

/** Whether the update's reviewer qualifies, same-family only where the policy allows it. */
function qualifies(row: Row, input: UpdateInput, ports: UpdatePorts): boolean {
  const catalog = loadCatalog(input.catalogPath, input.assetsPath);
  const author = implementerModel(row, catalog);
  const { assets, offers, poolId, models } = reviewOffers(
    catalog,
    input.assets,
    discovery(input.discovery),
  );
  const offered = families(models);
  const given = typeof input.risk === "string" && input.risk !== "" ? input.risk : "low";
  const risk = truthy(input.required) ? "high" : given;
  const scoped = truthy(input.ledgerPath) && truthy(input.repo) && truthy(input.ref);
  const rows = scoped ? ports.scopeRows() : [];
  const scope = { risk, base: input.base, head: input.head, rows };
  const floor = reviewerFloor(catalog, input.assets, author.get("id"), scope);
  const usable = families(usableModels(catalog, assets, offers, input.now, floor, poolId));
  const named = family(author);
  const explicit = explicitCrossFamily(input.parsed);
  const same = sameFamilyAllowed(input.required, input.options, explicit, offered, named, usable);
  const sameFamilyRange: readonly [unknown, unknown] | undefined = same
    ? [input.base, input.head]
    : undefined;
  const found = qualifyingReview([row], [row], catalog, { model: author.get("id") }, named, {
    sameFamilyRange,
  });
  return found !== undefined;
}

/** `_accepted_update(...)`: the newest update review that admits the moved range, if any. */
export function acceptedUpdate(input: UpdateInput, ports: UpdatePorts): Row | undefined {
  for (const row of [...input.rounds].reverse()) {
    if (!candidate(row, input, ports) || !qualifies(row, input, ports)) continue;
    ports.observeDecision(true);
    return row;
  }
  ports.observeDecision(false);
  return undefined;
}
