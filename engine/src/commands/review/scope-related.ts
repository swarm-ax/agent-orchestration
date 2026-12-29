// Connects `scope` to the shared `dispatch-check` item-relation predicate without copying it.
import { isRunId } from "../../commands-dispatch/receipt-lookup.ts";
import { spawnTextExec, strip, type YamlMap } from "../../core/entry.ts";
import { effectiveAssets } from "../../host/harness-view.ts";
import {
  ambiguousPath,
  hasParentLink,
  isCleanPlainLocal,
  isRecord,
  isUnlinkedUnverifiedReceipt,
  numbered,
  oldRowsSettled,
  oldShorthandRows,
  otherItems,
  ownVerifiedPrRow,
  parseGithubRemote,
  ROUTE_SEG,
  rowRelation,
  safeAsciiLabel,
  safeShortLabel,
  UNPROVEN_LOCAL,
  type ItemRelationMatcher,
  type LegacyRowPolicy,
} from "../../host/item-relation.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { effectiveHarness } from "../../reviewer-selection/provider-view.ts";
import { isDict, PyFloat, PyInt, type PyJson, type PyObject } from "../landing/forge/py-json.ts";
import { aliasRepo, repoAliases, repoKey } from "../landing/identity.ts";
import { localEvidence, type LocalEvidence } from "./scope-local.ts";
import { cleanRef, POS_INT, reviewGit, type Git, type ResolvedScopeRef } from "./scope-ref.ts";

type Env = Readonly<Record<string, string | undefined>>;
type ScopeTarget = {
  readonly repo: string;
  readonly ref: string;
  readonly base?: string | undefined;
  readonly head?: string | undefined;
};

export interface ScopeRelation {
  local(entry: PyObject, project: string, collides: boolean): LocalEvidence;
  observe(entry: PyObject): void;
  ignoreOther(entry: PyObject): boolean;
  settled(): boolean;
}

export interface ScopeRelationContext {
  readonly locked?: boolean;
  readonly assets: YamlMap;
  readonly where: { cwd: string; env: Env };
  readonly git?: Git | undefined;
  readonly currentHarness?: string | undefined;
}

const PARENT_KEYS = ["amendment_of", "amends", "parent_digest", "parent_row_id", "parent_conflict"];
const LEGACY_SELECTION_EVENTS = new Set<unknown>(["select", "complete"]);
const PLAN_SHA = pythonRegex(String.raw`\A[0-9a-f]{40}(?:[0-9a-f]{24})?\Z`);
const SHORT_CLAIM = pythonRegex(String.raw`^(?:pr[-_ #]+|#)?([0-9]+)\Z`, "i");
const ITEM_TOKEN = pythonRegex(String.raw`^[A-Za-z0-9][A-Za-z0-9_.:-]*\Z`);
const normSha = (v: unknown): string => (typeof v === "string" ? strip(v).toLowerCase() : "");
const SCOPE_LEGACY_POLICY: LegacyRowPolicy = {
  events: LEGACY_SELECTION_EVENTS,
  reflessEvents: LEGACY_SELECTION_EVENTS,
  allowSameRepo: true,
  allowOtherRepo: true,
  validLocalRef: isCleanPlainLocal,
  strictLegacyFields: true,
};

function pyToPlain(value: PyJson): unknown {
  if (value instanceof PyFloat) return { "\u0000float": value.value };
  if (value instanceof PyInt) return value;
  if (Array.isArray(value)) return value.map(pyToPlain);
  if (isDict(value)) {
    const out: Record<string, unknown> = {};
    value.forEach((item, key) => {
      Object.defineProperty(out, key, {
        writable: true,
        enumerable: true,
        configurable: true,
        value: pyToPlain(item),
      });
    });
    return out;
  }
  return value;
}

/** Whether Python's `_claim` parses `label` as a forge/number claim rather than a legacy local ref. */
function legacyClaimRef(label: string): boolean {
  if (label.includes("://")) return false;
  if (SHORT_CLAIM.test(label)) return true;
  const hash = label.lastIndexOf("#");
  return hash > 0 && ITEM_TOKEN.test(label.slice(hash + 1));
}

function readGithubRemotes(
  git: Git | undefined,
  where: { cwd: string; env: Env },
): ReadonlySet<string> | undefined {
  const g =
    git ??
    reviewGit(spawnTextExec, {
      cwd: where.cwd,
      env: { ...where.env, GIT_OPTIONAL_LOCKS: "0" },
      keepEnv: ["GIT_*"],
    });
  const listed = g(["remote"]);
  if (listed.code !== 0) return undefined;
  const names = listed.text.split("\n").filter((name) => name !== "");
  const found = new Set<string>();
  for (const name of names) {
    const read = g(["remote", "get-url", "--", name]);
    const parsed = read.code === 0 ? parseGithubRemote(strip(read.text)) : undefined;
    if (parsed === undefined) return undefined;
    found.add(parsed);
  }
  return found;
}

function collidesWithTarget(label: string, id: unknown, raw: string, row: ScopeTarget): boolean {
  const cleanRaw = cleanRef(raw);
  if (label === raw || cleanRef(label) === row.ref || cleanRef(label) === cleanRaw) return true;
  return (
    isRecord(id) &&
    typeof id.local_id === "string" &&
    (id.local_id === raw || cleanRef(id.local_id) === row.ref)
  );
}

function safeUnrelatedOther(
  plain: Record<string, unknown>,
  raw: string,
  row: ScopeTarget,
): boolean {
  if (hasParentLink(plain)) return false;
  const links = plain.linked_issues;
  if (links !== undefined && links !== null && (!Array.isArray(links) || links.length > 0))
    return false;
  const repo = plain.repo;
  if (repo !== undefined && repo !== null && typeof repo !== "string") return false;
  const label = plain.ref;
  if (label !== undefined && label !== null) {
    if (typeof label !== "string") return false;
    if (strip(label) !== "" && (!safeAsciiLabel(label) || label.toLowerCase() === "item"))
      return false;
  }
  return !collidesWithTarget(typeof label === "string" ? label : "", plain.ref_identity, raw, row);
}

function safeScopeOther(plain: Record<string, unknown>, raw: string, row: ScopeTarget): boolean {
  const label = plain.ref;
  if (!safeShortLabel(label) || strip(label) === "" || label.toLowerCase() === "item") return false;
  if (label.endsWith("#") || hasParentLink(plain)) return false;
  const links = plain.linked_issues;
  if (links !== undefined && (!Array.isArray(links) || links.length > 0)) return false;
  if (typeof plain.repo !== "string" || strip(plain.repo) === "") return false;
  const id = plain.ref_identity;
  if (isRecord(id) && id.kind === "unverified" && id.item_id === "") return false;
  return !collidesWithTarget(label, id, raw, row);
}

function canSkipUnrelated(plain: Record<string, unknown>, row: ScopeTarget): boolean {
  // Python's `index_plan_scopes` only indexes `implementation` and `review-round` rows.
  if (plain.event !== "implementation" && plain.event !== "review-round") return true;
  if (Object.hasOwn(plain, "ref_identity")) {
    const id = plain.ref_identity;
    if (!isRecord(id) || id.kind !== "local" || id.external === "unverified") return true;
  } else {
    // Python upgrades legacy rows without `ref_identity` to local plans unless `_claim` parses them
    // or their ref/repo cannot decode as a legacy local identity.
    const label = plain.ref;
    if (
      typeof label !== "string" ||
      strip(label) === "" ||
      label.length === 64 ||
      legacyClaimRef(label) ||
      typeof plain.repo !== "string" ||
      strip(plain.repo) === ""
    )
      return true;
  }
  // `evaluate_plan_refsw` skips invalid/equal commit ranges and any plan whose base != target base.
  const base = normSha(plain.base);
  const head = normSha(plain.head);
  if (!PLAN_SHA.test(base) || !PLAN_SHA.test(head) || base === head) return true;
  const targetBase = normSha(row.base);
  return PLAN_SHA.test(targetBase) && base !== targetBase;
}

function eligibleScopeTarget(row: ScopeTarget, raw: string, r: ResolvedScopeRef): boolean {
  return (
    r.hasClaim &&
    POS_INT.test(r.itemId) &&
    safeShortLabel(row.ref) &&
    safeShortLabel(raw) &&
    !raw.includes("%") &&
    !row.ref.includes("%") &&
    (raw.includes("://") || !ROUTE_SEG.test(raw))
  );
}

function githubPrPath(
  row: ScopeTarget,
  r: ResolvedScopeRef,
  aliases: ReturnType<typeof repoAliases>,
): string | undefined {
  const path = typeof r.identity.repo_path === "string" ? r.identity.repo_path : undefined;
  if (
    !r.verified ||
    r.identity.authority !== "github.com" ||
    r.identity.kind !== "pr" ||
    path === undefined ||
    ambiguousPath(path)
  )
    return undefined;
  const canonical = `github.com/${path}#${r.itemId}`;
  return canonical.length < 64 && aliasRepo(repoKey(row.repo), aliases) === row.repo
    ? path
    : undefined;
}

/** Builds a per-scan relation guard sharing `dispatch-check`'s exact row predicates. */
export function createScopeRelation(
  row: ScopeTarget,
  raw: string,
  r: ResolvedScopeRef,
  ctx: ScopeRelationContext,
): ScopeRelation | undefined {
  if (!eligibleScopeTarget(row, raw, r)) return undefined;
  let effective: YamlMap;
  try {
    effective = effectiveAssets(
      ctx.assets,
      effectiveHarness(ctx.where.env, ctx.currentHarness),
    ).assets;
  } catch {
    return undefined;
  }
  const names = numbered(r.itemId);
  const aliases = repoAliases(effective);
  const ghPath = githubPrPath(row, r, aliases);
  const canonical = ghPath === undefined ? "" : `github.com/${ghPath}#${r.itemId}`;
  const ghSubject =
    ghPath === undefined
      ? undefined
      : { repo: row.repo, ref: canonical, path: ghPath, number: r.itemId };
  const baseOldRow =
    ghSubject !== undefined
      ? oldShorthandRows(
          { ref: canonical, repo: row.repo, identity: r.identity },
          effective,
          false,
          (id) => typeof id === "string" && isRunId(id),
        )
      : undefined;
  const oldRow =
    baseOldRow !== undefined && ghSubject !== undefined
      ? (candidate: Record<string, unknown>) =>
          baseOldRow(candidate) || isUnlinkedUnverifiedReceipt(candidate, ghSubject)
      : undefined;
  let elsewhereFn: ReturnType<typeof otherItems> | undefined;
  const elsewhere = (candidate: Record<string, unknown>) => {
    if (ghPath === undefined) return undefined;
    elsewhereFn ??= otherItems({
      repo: row.repo,
      number: r.itemId,
      alias: (name) => aliasRepo(name, aliases) ?? name,
      where: ctx.where,
      ref: canonical,
      path: ghPath,
      remotes: readGithubRemotes(ctx.git, ctx.where),
    });
    return elsewhereFn(candidate, false);
  };
  const allowLegacy = r.verified || (!UNPROVEN_LOCAL.test(raw) && !UNPROVEN_LOCAL.test(row.ref));
  const matcher: ItemRelationMatcher = {
    names,
    elsewhere,
    oldRow,
    ...(allowLegacy ? { legacy: SCOPE_LEGACY_POLICY } : {}),
  };
  const observed: { row: Record<string, unknown> }[] = [];
  const local = localEvidence(row, r.itemId, names, aliases, ctx);
  let sawOld = false;
  return {
    local: (entry, project, collides) =>
      local(entry, pyToPlain(entry) as Record<string, unknown>, project, collides),
    observe(entry) {
      if (oldRow === undefined) return;
      if (entry.get("event") === "review-round" || PARENT_KEYS.some((key) => entry.has(key)))
        observed.push({ row: pyToPlain(entry) as Record<string, unknown> });
    },
    ignoreOther(entry) {
      try {
        const plain = pyToPlain(entry) as Record<string, unknown>;
        if (ghSubject !== undefined && ownVerifiedPrRow(plain, ghSubject)) return true;
        if (
          oldRow !== undefined &&
          ghSubject !== undefined &&
          isUnlinkedUnverifiedReceipt(plain, ghSubject)
        ) {
          sawOld = true;
          observed.push({ row: plain });
          return true;
        }
        const relation = rowRelation(plain, matcher);
        if (relation === "legacy-unrelated") {
          const label = plain.ref;
          return (
            label === undefined ||
            (typeof label === "string" &&
              label !== raw &&
              cleanRef(label) !== row.ref &&
              cleanRef(label) !== cleanRef(raw))
          );
        }
        if (relation === "unrelated")
          return safeUnrelatedOther(plain, raw, row) && canSkipUnrelated(plain, row);
        if (!safeScopeOther(plain, raw, row)) return false;
        if (relation === "elsewhere") return true;
        // Python's `_scope_receipts` only inspects `implementation` rows, so non-implementation
        // rows from another repository produce no advisory or `ref_shadow` under `scope`.
        if (relation === "elsewhere-advised") return plain.event !== "implementation";
        if (relation === "old-shorthand") {
          sawOld = true;
          observed.push({ row: plain });
          return true;
        }
        return false;
      } catch {
        return false;
      }
    },
    settled() {
      if (!sawOld || oldRow === undefined) return true;
      return (
        oldRowsSettled({ oldRow, names, repo: row.repo, aliases }, observed, effective) ===
        undefined
      );
    },
  };
}
