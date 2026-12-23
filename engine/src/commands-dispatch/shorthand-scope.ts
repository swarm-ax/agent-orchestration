import { repoOf } from "../commands/ledger/log-repo.ts";
import { get } from "../commands/retro/ledger.ts";
import { preference, type YamlMap } from "../core/entry.ts";
import { pythonRegex } from "../parity/regex.ts";
import { isAscii } from "./pycompat.ts";
import { deferNow, type DispatchEnv } from "./result.ts";

export type Vars = Readonly<Record<string, string | undefined>>;
type Fields = Readonly<Record<string, unknown>>;

/** The only `--ref` spellings answered: a bare label, `#` optional, that `_clean_ref` keeps as is. */
const PLAIN_REF = pythonRegex(String.raw`^#?[A-Za-z0-9][A-Za-z0-9._-]{0,62}\Z`);
const scopeRefusal = "pass the same --ref and repository used for select";

/** Might the row be about the requested item under another spelling (`#6`, `acme/r#6`, a URL)? */
function mayBeItem(row: Fields, ref: string): boolean {
  const spelled = get(row, "ref");
  if (spelled === undefined || spelled === null) return false;
  if (typeof spelled !== "string" || !isAscii(spelled)) return true;
  const item = ref.slice(Math.max(ref.lastIndexOf("#"), ref.lastIndexOf("/")) + 1).toLowerCase();
  return item === "" || spelled.toLowerCase().endsWith(item);
}

/** Inputs Python reads, and may hold on, before this check; the port models none of them. */
function readEarlier(
  receipt: Fields,
  ref: string,
  rows: readonly Fields[],
  assets: YamlMap,
): boolean {
  const range = [get(receipt, "base"), get(receipt, "head")];
  const history = rows.some((row) => {
    const event = get(row, "event");
    return event === "review-round" || event === "review-cap";
  });
  const others = rows.filter((row) => get(row, "run_id") !== get(receipt, "run_id"));
  return (
    history ||
    get(receipt, "role") === "orchestrator" ||
    range.some((end) => (end ?? null) !== null) ||
    preference(assets, "review.repo_transfers") !== undefined ||
    others.some((row) => mayBeItem(row, ref))
  );
}

/**
 * `require_shorthand_receipt_scope`: a bare `#N` receipt binds only the ref and repository it was
 * selected for. Python's review history, reviewed range, orchestrator context and identity
 * admission (repository transfers, rows that spell the item otherwise) come first, so those inputs
 * defer, as do repository aliases, a git environment and any repository the port cannot derive.
 */
export function shorthandScope(
  receipt: Fields,
  ref: string,
  rows: readonly Fields[],
  assets: YamlMap,
  env: DispatchEnv,
  vars: Vars | undefined,
): string | undefined {
  if (get(receipt, "exact_shorthand") !== true) return undefined;
  // Spaces, paths and URLs hide other spellings of the item, or fail Python's URL parse first.
  if (!PLAIN_REF.test(ref)) deferNow("ref spelling needs Python");
  if (readEarlier(receipt, ref, rows, assets)) deferNow("state read before the scope check");
  if (get(receipt, "ref") !== ref) return scopeRefusal;
  if (preference(assets, "ledger.repo_aliases") !== undefined) deferNow("repository aliases");
  // GIT_DIR, GIT_WORK_TREE and the like steer which repository Python's git reads.
  if (vars === undefined || Object.keys(vars).some((name) => name.startsWith("GIT_")))
    deferNow("git environment needs Python");
  return repoOf("", { cwd: env.cwd, env: vars }) === get(receipt, "repo")
    ? undefined
    : scopeRefusal;
}
