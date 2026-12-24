import { pythonRegex } from "../../parity/regex.ts";
import { parseJson } from "../selection/io.ts";
import { deferNow } from "../shared/result.ts";
import { ledgerLines } from "./reader.ts";

/** A ledger row as a `Map`: keys come from the file, so they are never read as object properties. */
export type Row = ReadonlyMap<string, unknown>;
/** A ledger row with the line it came from, so a number is judged by its spelling. */
export type Seen = { row: Row; line: string };
export type Attempt = { select?: Seen; complete?: Seen };

/** A `--ref` that `_clean_ref` keeps as typed and that names no forge item (no `#`, `:`, `/`, bare number or `pr-N`). */
const REF = pythonRegex(String.raw`^(?:[A-Za-z0-9][A-Za-z0-9._-]{0,61}[A-Za-z0-9._]|[A-Za-z])\Z`);
/** A ref that is only a number: `_clean_ref` keeps it as typed and `_claim` names no repository. */
const NUMBERED = pythonRegex(String.raw`^(?:#?[0-9]{1,32}|pr-[1-9][0-9]{0,31})\Z`, "i");
const ITEM = pythonRegex(String.raw`^(?:pr[-_]+)?[0-9]+\Z`, "i");
/** A `--note` that `_clean_note` returns untouched: plain words, one space apart, at most 160 characters. */
const NOTE = pythonRegex(String.raw`^[A-Za-z0-9.,;:!?()'"_= -]{1,160}\Z`);
const SPACING = pythonRegex(String.raw`^ | $|  `);
const KEYWORD = pythonRegex(
  String.raw`pass|pwd|secret|token|api[_-]?key|credential|auth|cookie|session|prompt|system|user|assistant`,
  "i",
);
const TOKEN = pythonRegex(
  String.raw`\b(?:gh[pousr]_|github_pat_|sk-|xox[abpr]-|AKIA)|[A-Za-z0-9_=-]{40}`,
  "i",
);
const ROLES = ["implementer", "reviewer", "orchestrator", "unknown"];

export const safeRef = (ref: string): boolean => REF.test(ref) && !ITEM.test(ref);

const numberedRef = (ref: string): boolean => NUMBERED.test(ref);

/** `_SHORT`: Python files these spellings as a forge number. */
const SHORT = pythonRegex(String.raw`^(?:pr[-_ #]+|#)?[0-9]+\Z`, "i");
/** A URL mangled by cleaning, and the filesystem paths Python cuts to their last segment. */
const ODD = pythonRegex(String.raw`^(?:https?:-|[/~\\]|\.\.?/|[A-Za-z]:)`, "i");

/**
 * A label such as `item 1` or `fix/x`: Python files the row under `clean` (`_clean_ref`) and stamps a
 * local identity with the spelling as typed. Under 64 characters, past which it proves nothing.
 */
export const plainLabel = (ref: string, clean: string): boolean =>
  ref === ref.trim() &&
  !ref.includes("#") &&
  !ref.includes("://") &&
  !ODD.test(ref) &&
  !SHORT.test(ref) &&
  !SHORT.test(clean) &&
  clean !== "" &&
  clean.length < 64 &&
  ref.length <= 200;

/** The `--ref` shapes `log` answers. */
export const portedRef = (ref: string): boolean => safeRef(ref) || numberedRef(ref);

/** Anything `_clean_note` could redact (prompt text, secret values, paths, token-like runs) is not safe. */
export const safeNote = (note: string): boolean =>
  NOTE.test(note) &&
  !SPACING.test(note) &&
  !TOKEN.test(note) &&
  !((note.includes(":") || note.includes("=")) && KEYWORD.test(note));

type Identity = Record<string, string | number>;

const localIdentity = (repo: string, ref: string): Identity => ({
  version: 1,
  kind: "local",
  namespace: repo,
  local_id: ref,
});

export const unverified = (item: string): Identity => ({
  version: 1,
  kind: "unverified",
  item_kind: "unknown",
  item_id: item,
  claim: "",
});

/**
 * `_resolve_input`: what the oracle stamps on a row whose `safeRef` or `numberedRef` names no
 * forge item. `pr-N` stays a local name marked unverified; `#N` and `N` name no repository.
 */
export function refIdentity(repo: string, ref: string): Identity {
  if (!numberedRef(ref)) return localIdentity(repo, ref);
  if (ref.includes("-")) return { ...localIdentity(repo, ref), external: "unverified" };
  return unverified(ref.replace("#", ""));
}

/** `inherited_ref` for a select that stored no identity: a numbered ref gains no item number. */
export const inheritedIdentity = (repo: string, ref: string): Identity =>
  numberedRef(ref) ? unverified("") : localIdentity(repo, ref);

/**
 * `_ledger_attempt` for each of `refs`, in one pass: the latest select of that ref by `role` and the
 * complete logged after it, over the archives and the active file. A ledger Python would read
 * differently (carriage returns, bad UTF-8, a row that is not JSON, a rollup) defers; rows that are
 * valid JSON but not objects are skipped as Python does.
 */
export function priorAttempts(
  real: string,
  repo: string,
  refs: readonly string[],
  role: string,
  repoKey: (name: string) => string,
): (ref: string) => Attempt {
  const found = new Map<string, Attempt>();
  for (const ref of refs) found.set(ref, {});
  for (const { text: line } of ledgerLines(real, { events: ["select", "complete"] })) {
    if (line.trim() === "") continue;
    const row = parseJson(line);
    if (row === undefined) return deferNow("ledger row needs Python to read");
    if (typeof row !== "object" || row === null || Array.isArray(row)) continue;
    // Judged before the row becomes a `Map`: a large ledger is mostly other items' rows.
    const { event, role: stored, repo: named, ref: item } = row as Record<string, unknown>;
    const owner = typeof stored === "string" && ROLES.includes(stored) ? stored : "implementer";
    if ((event !== "select" && event !== "complete") || owner !== role) continue;
    const current = typeof item === "string" ? found.get(item) : undefined;
    if (current === undefined || typeof named !== "string") continue;
    if (named !== repo && repoKey(named) !== repo) continue;
    // A row under a replaced name keeps that name in the identity Python derives from it.
    if (named !== repo) return deferNow("stored repository is aliased");
    const seen: Seen = { row: new Map(Object.entries(row)), line };
    if (event === "select") {
      delete current.complete;
      current.select = seen;
    } else current.complete = seen;
  }
  return (ref) => found.get(ref) ?? {};
}
