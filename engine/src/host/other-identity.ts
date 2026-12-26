import { isAscii, isPrintable } from "../commands-dispatch/pycompat.ts";
import { portedRef, refIdentity } from "../commands/ledger/attempt.ts";
import { capRefKey } from "../commands/review/review-rows.ts";
import { pythonRegex } from "../parity/regex.ts";
import { cleanRef } from "../projection/clean-ref.ts";

const ROUTE_SEG = pythonRegex(
  String.raw`(?:/(?:pull-requests|pulls?|merge_requests|issues)/|-(?:pull-requests|pulls?|merge_requests|issues)-)`,
  "i",
);
const SPECIAL = pythonRegex(String.raw`[#@?]|://`);
const SHORT_NUM = pythonRegex(String.raw`^(?:pr[-_ #]+)?[0-9]+\Z`, "i");
const HTTP_FLAT = pythonRegex(String.raw`^https?:-`, "i");
const PATH_PREFIX = pythonRegex(String.raw`^(?:[/~\\]|\.\.?/|[A-Za-z]:[/\\])`);
const SUFFIXED = pythonRegex(String.raw`^(?:pr-|#)?[0-9]+-[a-z0-9-]+\Z`, "i");
const PR_EXT = pythonRegex(String.raw`^pr-([1-9][0-9]*)\Z`, "i");
const DIGITS = pythonRegex(String.raw`^0*([1-9][0-9]*)\Z`);
const LEAD_DOT_SLASH = pythonRegex(String.raw`^[./]+`);
const GH_REMOTE = pythonRegex(
  String.raw`^(?:https?://github\.com/|git@github\.com:|ssh://git@github\.com/)([A-Za-z0-9-]+/[A-Za-z0-9_.-]+?)(?:\.git)?\Z`,
);
const PLAIN_LABEL = pythonRegex(String.raw`^(?:pr-|[^#@?/\s]*#)?([1-9][0-9]*)\Z`);
const PULL_LABEL = pythonRegex(
  String.raw`^[^#@?/\s]*-pull-([1-9][0-9]*)(?:-(?:files|commits(?:-[a-fA-F0-9]+)?|changes|diffs|checks))?\Z`,
);
const GH_SLASH = pythonRegex(
  String.raw`^github\.com/([A-Za-z0-9-]+/[A-Za-z0-9_.-]+)#([1-9][0-9]{0,8})\Z`,
);
const GH_CLEANED = pythonRegex(String.raw`^github\.com-([a-z0-9_.-]+)#([0-9]+)\Z`, "i");
const WEB_URL = pythonRegex(
  String.raw`^https?://github\.com/([A-Za-z0-9-]+/[A-Za-z0-9_.-]+)/(pull-requests|pulls?|merge_requests|issues)/([1-9][0-9]*)\Z`,
  "i",
);
const FLAT_REF = pythonRegex(
  String.raw`^[^#@?/\s]+-(pull-requests|pulls?|merge_requests|issues)-([1-9][0-9]*)\Z`,
  "i",
);
const GH_REPO_PATH = pythonRegex(String.raw`^[a-z0-9-]+/[a-z0-9_.-]+\Z`);
const NUMERIC = pythonRegex(String.raw`^[1-9][0-9]*\Z`);
const ALL_DIGITS = pythonRegex(String.raw`^[0-9]+\Z`);
const SUFFIXED_ITEM_ID = pythonRegex(String.raw`^[A-Za-z0-9][A-Za-z0-9_.:-]*\Z`);
const PARENTS = ["amendment_of", "amends", "parent_digest", "parent_row_id", "parent_conflict"];
const CONTROLS = ["pin", "pinned", "disputed_authorship", "author_conflict", "cap_decision"];
const PR_ROUTES = ["pull", "pulls", "pull-requests", "merge_requests"];
const LOCAL_KEYS = new Set(["version", "kind", "namespace", "local_id", "external"]);
const UNVERIFIED_KEYS = new Set(["version", "kind", "item_kind", "item_id", "claim"]);
const FORGE_KEYS = new Set(["version", "kind", "authority", "repo_path", "item_id", "proof"]);

type PlainObject = Record<string, unknown>;
type ForgeFact = { kind: "pr" | "issue"; repoPath: string; itemId: string; route?: string };

export type OtherContext = {
  repo: string;
  ref: string;
  path: string;
  number: string;
  remotes: ReadonlySet<string> | undefined;
  fold: (name: string) => string;
  isForeign: (row: PlainObject) => boolean;
  isDeclared: (name: string) => boolean;
};

const isRecord = (v: unknown): v is PlainObject =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const hasParentLink = (row: PlainObject): boolean => PARENTS.some((f) => Boolean(row[f]));
const routeMatchesKind = (route: string, kind: string): boolean =>
  kind === "issue" ? route === "issues" : PR_ROUTES.includes(route);
const safeShortLabel = (v: unknown): v is string =>
  typeof v === "string" && v.length > 0 && v.length < 64 && isAscii(v) && isPrintable(v);
const plainLocal = (s: string): boolean =>
  safeShortLabel(s) &&
  s.trim() === s &&
  !SPECIAL.test(s) &&
  !ROUTE_SEG.test(s) &&
  !SHORT_NUM.test(s) &&
  !HTTP_FLAT.test(s) &&
  !PATH_PREFIX.test(s);
const plainClaim = (v: unknown): boolean =>
  v === undefined || v === "" || (typeof v === "string" && !SPECIAL.test(v) && !ROUTE_SEG.test(v));
const itemMentionsNumber = (v: unknown, number: string): boolean =>
  typeof v === "string" && DIGITS.exec(v)?.[1] === number;

export function parseGithubRemote(url: string): string | undefined {
  const match = GH_REMOTE.exec(url);
  return match === null ? undefined : `github.com/${(match[1] ?? "").toLowerCase()}`;
}

export function sameIdentity(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (!isRecord(left) || !isRecord(right)) return false;
  const keys = Object.keys(left);
  return (
    keys.length === Object.keys(right).length &&
    keys.every((k) => Object.hasOwn(right, k) && sameIdentity(left[k], right[k]))
  );
}

function parseProof(
  proof: PlainObject,
  kind: "pr" | "issue",
  endpoint: string,
  itemId: string,
): { ok: true; route?: string } | undefined {
  const n = Object.keys(proof).length;
  if (n === 1 && proof.fetch === endpoint) return { ok: true };
  if (n === 2 && proof.fetch === endpoint && typeof proof.route === "string")
    return routeMatchesKind(proof.route, kind) ? { ok: true, route: proof.route } : undefined;
  if (
    n === 2 &&
    kind === "pr" &&
    proof.adapter === "github" &&
    proof.target === `${endpoint}#${itemId}`
  )
    return { ok: true };
  return undefined;
}

function parseGithubForge(raw: unknown): ForgeFact | undefined {
  if (!isRecord(raw)) return undefined;
  const keys = Object.keys(raw);
  if (keys.length !== FORGE_KEYS.size || !keys.every((k) => FORGE_KEYS.has(k))) return undefined;
  const { version, kind, authority, repo_path: repoPath, item_id: itemId, proof } = raw;
  if (version !== 1 || (kind !== "pr" && kind !== "issue") || authority !== "github.com")
    return undefined;
  if (typeof repoPath !== "string" || !GH_REPO_PATH.test(repoPath)) return undefined;
  if (typeof itemId !== "string" || !NUMERIC.test(itemId) || !isRecord(proof)) return undefined;
  const parsed = parseProof(proof, kind, `github.com/${repoPath}`, itemId);
  if (parsed === undefined) return undefined;
  return parsed.route === undefined
    ? { kind, repoPath, itemId }
    : { kind, repoPath, itemId, route: parsed.route };
}

function refMatchesForge(
  label: string,
  subjectRef: string,
  path: string,
  fact: ForgeFact,
): boolean {
  if (label === subjectRef || label === cleanRef(subjectRef)) return true;
  const web =
    label.startsWith("https://") || label.startsWith("http://") ? WEB_URL.exec(label) : null;
  const flat = web === null ? FLAT_REF.exec(label) : null;
  if (web === null && flat === null) return false;
  if (web !== null && (web[1] ?? "").toLowerCase() !== path) return false;
  const route = ((web !== null ? web[2] : flat?.[1]) ?? "").toLowerCase();
  const item = web !== null ? web[3] : flat?.[2];
  return (
    item === fact.itemId &&
    routeMatchesKind(route, fact.kind) &&
    (fact.route === undefined || fact.route === route)
  );
}

export function classifyOwnRow(
  row: PlainObject,
  subject: { repo: string; ref: string; path: string; number: string },
): boolean {
  if (row.repo !== subject.repo || hasParentLink(row)) return false;
  if (row.event === "review-round" || row.event === "review-cap") return false;
  if (!safeShortLabel(row.ref) || subject.ref.length >= 64) return false;
  const fact = parseGithubForge(row.ref_identity);
  if (fact === undefined || fact.repoPath !== subject.path || fact.itemId !== subject.number)
    return false;
  return refMatchesForge(row.ref, subject.ref, subject.path, fact);
}

export function isPlainUnverifiedReceipt(
  row: PlainObject,
  subject: { repo: string; ref: string; number: string },
): boolean {
  if (row.event !== "select-receipt" || row.repo !== subject.repo) return false;
  if (hasParentLink(row) || CONTROLS.some((f) => Boolean(row[f]))) return false;
  if (!safeShortLabel(row.ref) || subject.ref.length >= 64) return false;
  const named = PLAIN_LABEL.exec(row.ref) ?? PULL_LABEL.exec(row.ref);
  if (named?.[1] !== subject.number) return false;
  const fact = row.ref_identity;
  if (!isRecord(fact) || !Object.keys(fact).every((k) => UNVERIFIED_KEYS.has(k))) return false;
  return (
    fact.version === 1 &&
    fact.kind === "unverified" &&
    fact.item_id === subject.number &&
    plainClaim(fact.claim)
  );
}

function foreignExternalLocal(
  label: string,
  localId: string,
  number: string,
  sameRepo: boolean,
): boolean | undefined {
  if (sameRepo || label !== localId) return undefined;
  const pr = PR_EXT.exec(localId);
  return pr === null ? undefined : pr[1] === number;
}

function classifyLocal(
  row: PlainObject,
  label: string,
  fact: PlainObject,
  ctx: OtherContext,
  sameRepo: boolean,
): boolean | undefined {
  if (sameRepo && row.event === "implementation") return undefined;
  if (!Object.keys(fact).every((k) => LOCAL_KEYS.has(k))) return undefined;
  if (fact.version !== 1 || fact.kind !== "local") return undefined;
  const { namespace, local_id: localId, external } = fact;
  if (typeof namespace !== "string" || namespace === "" || typeof localId !== "string")
    return undefined;
  if (external === "unverified") return foreignExternalLocal(label, localId, ctx.number, sameRepo);
  if (external !== undefined && external !== null) return undefined;
  if (cleanRef(localId) !== label || !plainLocal(label) || !plainLocal(localId)) return undefined;
  const cleanedSubject = cleanRef(ctx.ref);
  return label === cleanedSubject || localId === ctx.ref || localId === cleanedSubject
    ? undefined
    : false;
}

function claimNamesSubject(rawClaim: unknown, ctx: OtherContext): boolean {
  const claim = typeof rawClaim === "string" ? rawClaim : "";
  if (claim === "") return false;
  const folded = ctx.fold(claim);
  return (
    folded === ctx.fold(ctx.repo) ||
    claim.toLowerCase() === ctx.path ||
    claim.toLowerCase() === `github.com/${ctx.path}` ||
    ctx.isDeclared(folded)
  );
}

function classifyUnverified(
  row: PlainObject,
  label: string,
  fact: PlainObject,
  ctx: OtherContext,
): boolean | undefined {
  if (!Object.keys(fact).every((k) => UNVERIFIED_KEYS.has(k))) return undefined;
  if (fact.version !== 1 || fact.kind !== "unverified") return undefined;
  const foreign = ctx.isForeign(row);
  if (
    (plainLocal(label) || SUFFIXED.test(label)) &&
    plainClaim(fact.claim) &&
    !itemMentionsNumber(fact.item_id, ctx.number) &&
    (foreign || row.event !== "implementation")
  )
    return false;
  if (!foreign || claimNamesSubject(fact.claim, ctx)) return undefined;
  if (fact.item_id === ctx.number) return true;
  return typeof fact.item_id === "string" && !itemMentionsNumber(fact.item_id, ctx.number)
    ? false
    : undefined;
}

function refWitnessIsOtherItem(label: string, subjectRef: string, number: string): boolean {
  const hash = label.indexOf("#");
  if (hash >= 0 && !label.includes("://") && !label.includes("@") && !label.includes("?")) {
    const tail = label.slice(hash + 1).replace(LEAD_DOT_SLASH, "");
    return !itemMentionsNumber(tail, number) && cleanRef(label) !== cleanRef(subjectRef);
  }
  return plainLocal(label);
}

function classifyForge(
  row: PlainObject,
  label: string,
  fact: ForgeFact,
  ctx: OtherContext,
): boolean | undefined {
  if (fact.itemId !== ctx.number && refWitnessIsOtherItem(label, ctx.ref, ctx.number)) return false;
  const remote = `github.com/${fact.repoPath}`;
  if (fact.repoPath !== ctx.path && ctx.isForeign(row) && ctx.remotes?.has(remote) === false)
    return false;
  return undefined;
}

function isForeignFlattened(label: string, path: string): boolean {
  if (label.trim() !== label || SPECIAL.test(label) || label.includes("/")) return false;
  if (!ROUTE_SEG.test(label) && !HTTP_FLAT.test(label)) return false;
  const cleanedPath = cleanRef(path)?.toLowerCase() ?? "";
  return cleanedPath !== "" && !label.toLowerCase().includes(cleanedPath) && !SHORT_NUM.test(label);
}

function classifyForeignLegacy(
  row: PlainObject,
  label: string,
  ctx: OtherContext,
): boolean | undefined {
  if (!ctx.isForeign(row)) return undefined;
  if (plainLocal(label) || isForeignFlattened(label, ctx.path)) return false;
  const slash = GH_SLASH.exec(label);
  if (slash !== null) {
    const otherPath = (slash[1] ?? "").toLowerCase();
    return otherPath !== ctx.path && ctx.remotes?.has(`github.com/${otherPath}`) === false
      ? false
      : undefined;
  }
  const cleaned = GH_CLEANED.exec(label);
  if (cleaned === null) return undefined;
  const slug = (cleaned[1] ?? "").toLowerCase();
  const named = ctx.fold(`github.com-${slug}`);
  if (
    slug !== (cleanRef(ctx.path)?.toLowerCase() ?? "") &&
    named !== ctx.fold(ctx.repo) &&
    !ctx.isDeclared(named)
  )
    return cleaned[2] === ctx.number;
  return undefined;
}

function nonNumericPrId(held: PlainObject, path: string): string | undefined {
  const keys = Object.keys(held);
  if (keys.length !== FORGE_KEYS.size || !keys.every((k) => FORGE_KEYS.has(k))) return undefined;
  const { version, kind, authority, repo_path: repoPath, item_id: itemId, proof } = held;
  if (version !== 1 || kind !== "pr" || authority !== "github.com" || repoPath !== path)
    return undefined;
  if (!isRecord(proof) || Object.keys(proof).length !== 1 || proof.fetch !== `github.com/${path}`)
    return undefined;
  return typeof itemId === "string" && SUFFIXED_ITEM_ID.test(itemId) && !ALL_DIGITS.test(itemId)
    ? itemId
    : undefined;
}

// Python takes no item witness from a label cut at 64 characters, only its own spelling.
function isCutSpelling(label: string, itemId: string, ctx: OtherContext): boolean {
  const written = `github.com/${ctx.path}#${itemId}`;
  const sources = [written, `${ctx.path}#${itemId}`, `${ctx.repo}#${itemId}`];
  return label === written || sources.some((source) => label === cleanRef(source));
}

// Python reads a forge route before "#" as a witness and strips a final "-" from the item.
function isWholeSpelling(label: string, itemId: string, ctx: OtherContext): boolean {
  const hash = label.indexOf("#");
  if (hash <= 0 || label.indexOf("#", hash + 1) >= 0) return false;
  if (label.slice(hash + 1) !== itemId || itemId.endsWith("-")) return false;
  if (label.trim() !== label || PATH_PREFIX.test(label)) return false;
  if (ROUTE_SEG.test(label.slice(0, hash))) return false;
  if (label.includes("://") || label.includes("@") || label.includes("?")) return false;
  const cleaned = cleanRef(label);
  return cleaned !== cleanRef(ctx.ref) && cleaned !== ctx.ref;
}

// `select` and `complete` store uncleaned labels, so this rule has no length limit of its own.
function isNonNumericPrRow(
  row: PlainObject,
  label: unknown,
  held: unknown,
  ctx: OtherContext,
): boolean {
  if (typeof label !== "string" || label === "" || label.includes("%")) return false;
  if (!isAscii(label) || !isPrintable(label) || !isRecord(held)) return false;
  if (row.repo !== ctx.repo || !PICK_HISTORY.has(row.event) || hasParentLink(row)) return false;
  if (CONTROLS.some((f) => Boolean(row[f]))) return false;
  const itemId = nonNumericPrId(held, ctx.path);
  if (itemId === undefined) return false;
  return label.length === 64
    ? isCutSpelling(label, itemId, ctx)
    : isWholeSpelling(label, itemId, ctx);
}

export function classifyOtherItem(row: PlainObject, ctx: OtherContext): boolean | undefined {
  if (row.event === "review-cap" || hasParentLink(row)) return undefined;
  const label = row.ref;
  const held = row.ref_identity;
  if (ctx.ref.length >= 64) return undefined;
  if (isNonNumericPrRow(row, label, held, ctx)) return false;
  if (!safeShortLabel(label)) return undefined;
  if (held === undefined) return classifyForeignLegacy(row, label, ctx);
  if (!isRecord(held)) return undefined;
  if (held.kind === "local") return classifyLocal(row, label, held, ctx, !ctx.isForeign(row));
  if (held.kind === "unverified") return classifyUnverified(row, label, held, ctx);
  const forge = parseGithubForge(held);
  return forge === undefined ? undefined : classifyForge(row, label, forge, ctx);
}

// Python can read a path component as the start of a forge route, or strip a Git suffix.
function ambiguousPath(path: unknown): boolean {
  if (typeof path !== "string") return false;
  return path.toLowerCase().endsWith(".git") || ROUTE_SEG.test(`/${path}/`);
}

const PICK_HISTORY = new Set<unknown>([
  "select",
  "select-floor",
  "select-receipt",
  "dispatch-check",
  "dispatch",
  "implementation",
  "complete",
  "self-review",
  "failure",
  "escalate",
  "friction",
]);

/** Only review rounds and cap decisions enter selection's cap history. A prior pick or
 * implementation can still supply identity evidence, so require a consistent stored label. */
export function selectHistoryRow(
  row: PlainObject,
  subject: { repo: string; ref: string; identity: PlainObject },
): "round" | "skip" | "uncertain" | undefined {
  if (row.repo !== subject.repo || hasParentLink(row) || row.ref_shadow !== undefined) return;
  if (CONTROLS.some((field) => Boolean(row[field]))) return;
  const label = row.ref;
  if (!safeShortLabel(label) || subject.ref.length >= 64) return;
  const round = row.event === "review-round";
  if (!round && !PICK_HISTORY.has(row.event)) return;
  if (ambiguousPath(subject.identity.repo_path)) return;
  const fact = parseGithubForge(row.ref_identity);
  if (fact === undefined) return selectionLabel(row, label, subject, round);
  if (fact.kind !== "pr" || ambiguousPath(fact.repoPath)) return;
  const canonical = `github.com/${fact.repoPath}#${fact.itemId}`;
  if (!refMatchesForge(label, canonical, fact.repoPath, fact)) return;
  if (subject.identity.kind === "pr" && subject.ref !== canonical) return;
  if (!round) return subject.ref === canonical ? "skip" : "uncertain";
  // A URL route can prove the very same PR yet have a different cap key. Python
  // reports that disagreement and marks the new receipt.
  if (canonical === subject.ref && capRefKey(label) === capRefKey(subject.ref)) return "round";
  return;
}

function selectionLabel(
  row: PlainObject,
  label: string,
  subject: { repo: string; ref: string; identity: PlainObject },
  round: boolean,
): "skip" | "uncertain" | undefined {
  if (!portedRef(label)) return;
  if (
    row.ref_identity !== undefined &&
    !sameIdentity(row.ref_identity, refIdentity(subject.repo, label))
  )
    return;
  if (
    plainLocal(subject.ref) &&
    plainLocal(label) &&
    row.ref_identity !== undefined &&
    capRefKey(label) !== capRefKey(subject.ref)
  )
    return "skip";
  return round ? undefined : "uncertain";
}
