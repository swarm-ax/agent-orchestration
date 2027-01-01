import { aliasRepo, type Aliases, repoAliases, repoKey } from "../commands/landing/identity.ts";
import { safeRef } from "../commands/ledger/attempt.ts";
import { checkoutPolicy, git, repoOf, toplevel } from "../commands/ledger/log-repo.ts";
import { preference, type YamlMap } from "../core/entry.ts";
import {
  numbered,
  oldRowsSettled,
  oldShorthandRows,
  otherItems,
  type OtherItemEvidence,
} from "../host/item-relation.ts";
import {
  ambiguousPath,
  classifyOwnRow,
  CONTROLS,
  hasParentLink,
  isPlainUnverifiedReceipt,
  parseGithubRemote,
  sameIdentity,
} from "../host/other-identity.ts";
import { pythonRegex } from "../parity/regex.ts";
import { cleanRef } from "../projection/clean-ref.ts";
import type { Accepted } from "./receipt-lookup.ts";
import { deferNow, type DispatchEnv, transfersSet } from "./result.ts";

export { aliasRepo };
export { numbered };
export { sameIdentity, parseGithubRemote };
export { CONTROLS, hasParentLink };
export { unverified } from "../commands/ledger/attempt.ts";
export { selectHistoryRow, type History, wellFormedShadow } from "../host/select-history.ts";
export {
  dispatchReviewRow,
  noteElsewhere,
  noteOwn,
  plainSelectIgnore,
  requireSettled,
} from "../host/select-doubt.ts";

export { namesItem, signal } from "./verdict-labels.ts";
export { selectAncestors } from "../commands-routing/select-ancestors.ts";

const ODD = pythonRegex(
  String.raw`^(?:pr[0-9]|#?0|item\Z)|-(?:pull-requests|pulls?|merge_requests|issues)-`,
  "i",
);

const PLAN = pythonRegex(String.raw`^plan:[A-Za-z0-9](?:[A-Za-z0-9_.-]{0,57}[A-Za-z0-9_.])?\Z`);

/** A plan label that both the claim rules and the ledger keep as typed. */
export const localPlanRef = (ref: string): boolean => PLAN.test(ref);

// A lowercase github.com ref: the one spelling that needs no normalising to name its pull request.
export const PULL = pythonRegex(
  String.raw`^github\.com/([a-z0-9-]+/[a-z0-9_.-]+)#([1-9][0-9]{0,8})\Z`,
);

export const PULL_URL = pythonRegex(
  String.raw`^https://github\.com/([a-z0-9-]+/[a-z0-9_.-]+)/pull/([1-9][0-9]{0,8})\Z`,
);

export type Subject = {
  /** Scan and invalidate the entire ledger when the identity is not a numeric pull request. */
  conservative?: true;
  trackedImplementer?: true;
  ref: string;
  repo: string;
  aliases?: Aliases;
  /** Whether a row's label could name the item. */
  names: (label: string) => boolean;
  /** The `ref_identity` a fetch remote proves for the ref. */
  identity: Record<string, unknown>;
  /** For another repository's own item under the number: whether Python's advisory is about it.
   * `undefined` when the row could stand for this pull request. */
  elsewhere: (
    row: Record<string, unknown>,
    selecting?: boolean,
  ) => boolean | "tentative" | undefined;
  sameRow?: (row: Record<string, unknown>) => boolean;
  /** A legacy work row subject to the host cap and parent-link checks. */
  oldRow?: (row: Record<string, unknown>) => boolean;
  unverifiedReceipt?: (row: Record<string, unknown>) => boolean;
  numberedReview?: { path: string; number: string };
};

/** Whether Python records the receipt's repository unchanged: `_alias_repo(_repo_key(repo))`. */
export const canonicalRepo = (repo: string, aliases: Aliases): boolean =>
  aliasRepo(repoKey(repo), aliases) === repo;

/** A receipt of another repository than the checkout's is served as Python serves it, under the
 * receipt's own name. Python renames a path, padded or aliased one in the row, which is not
 * modelled. */
function requireCanonicalRepo(repo: string, aliases: Aliases): void {
  if (!canonicalRepo(repo, aliases)) deferNow("the receipt is for another repository");
}

/** Whether Python applies the checkout's `Review-options` to the receipt's repository: it is the
 * checkout's own, or `--repo-dir` names that checkout. */
export function ownPolicy(
  repo: unknown,
  assets: YamlMap,
  env: DispatchEnv,
  repoDir: boolean,
): boolean {
  if (repoDir) return true;
  const where = { cwd: env.repoRoot, env: env.env ?? deferNow("no environment") };
  const aliases = repoAliases(assets);
  return repoOf("", where, aliases) === repo;
}

/** Whether the call runs at the top of a checkout whose policy declares this `Repo-name`, the only
 * name Python lists as a verified project. */
export function declaresRepo(repo: string, { cwd, env }: DispatchEnv): boolean {
  const where = { cwd, env: env ?? deferNow("no environment") };
  return toplevel(where) === cwd && checkoutPolicy(where).fields.get("Repo-name") === repo;
}

const SUFFIXED_FORGE = pythonRegex(
  String.raw`^(github\.com/[a-z0-9-]+/[a-z0-9_.-]+)#([1-9][0-9]*-[A-Za-z0-9][A-Za-z0-9_.:-]*)\Z`,
);

export function suffixedSubject(
  ref: string,
  repo: string,
  accepted: Accepted,
  env: DispatchEnv,
): Subject | undefined {
  const { row, view, assets } = accepted;
  if (!canonicalRepo(repo, repoAliases(assets))) return undefined;
  const match = SUFFIXED_FORGE.exec(ref);
  if (match === null) return undefined;
  const [, name = "", item = ""] = match;
  const prefix = numbered(item.split("-")[0] ?? "");
  const names = (label: string): boolean =>
    label.toLowerCase().includes(item.toLowerCase()) || prefix(label);
  const strings = (value: unknown): string[] =>
    typeof value === "string"
      ? [value]
      : typeof value === "object" && value !== null
        ? Object.values(value).flatMap(strings)
        : [];
  if (
    view.entries.some(
      ({ row: entry }) =>
        entry.event === "identity-correction" ||
        ((strings(entry).some(names) ||
          (entry.ref !== undefined && typeof entry.ref !== "string")) &&
          (entry.ref_shadow !== undefined ||
            hasParentLink(entry) ||
            CONTROLS.some((key) => Boolean(entry[key])) ||
            (Array.isArray(entry.linked_issues) && entry.linked_issues.length > 0))),
    )
  )
    return undefined;
  if (item.endsWith("-")) return undefined;
  const claim = name.endsWith(".git") ? name.slice(0, -4) : name;
  const path = claim.slice("github.com/".length);
  if (path.split("/").some((part) => part === "" || part === "." || part === ".."))
    return undefined;
  const unverified = { version: 1, kind: "unverified", item_kind: "unknown", item_id: item, claim };
  const proved = {
    version: 1,
    authority: "github.com",
    repo_path: path,
    kind: "pr",
    item_id: item,
    proof: { fetch: claim },
  };
  const identity = sameIdentity(row.ref_identity, unverified) ? unverified : proved;
  if (!sameIdentity(row.ref_identity, identity)) return undefined;
  if (identity.kind === "pr") {
    if (env.env === undefined) return undefined;
    const where = { cwd: env.cwd, env: env.env };
    const remotes = git(where, ["remote"]);
    if (remotes.code !== 0) return undefined;
    const urls = ["https://github.com/", "git@github.com:", "ssh://git@github.com/"].flatMap(
      (transport) => [transport + path, `${transport}${path}.git`],
    );
    if (
      !remotes.stdout
        .split("\n")
        .filter(Boolean)
        .some((remote) => {
          const result = git(where, ["remote", "get-url", "--", remote]);
          return result.code === 0 && urls.includes(result.stdout.trim());
        })
    )
      return undefined;
  }
  return { ref, repo, identity, conservative: true, names, elsewhere: () => undefined };
}

export function subjectOf(
  ref: string,
  repo: string,
  assets: YamlMap,
  env: DispatchEnv,
  evidence?: OtherItemEvidence,
): Subject {
  const urlMatch = PULL_URL.exec(ref);
  const [, path = "", number = ""] =
    urlMatch ?? PULL.exec(ref) ?? deferNow("ref form needs the claim rules");
  if (
    urlMatch !== null &&
    (path.endsWith(".git") || path.split("/").some((part) => part === "." || part === ".."))
  )
    deferNow("ref form needs the claim rules");
  const where = { cwd: env.cwd, env: env.env ?? deferNow("no environment") };
  const aliases = repoAliases(assets);
  const alias = (name: string): string => aliasRepo(name, aliases) ?? name;
  requireCanonicalRepo(repo, aliases);
  const spellings = ["https://github.com/", "git@github.com:", "ssh://git@github.com/"];
  const wanted = spellings.flatMap((prefix) => [prefix + path, `${prefix}${path}.git`]);
  const names = git(where, ["remote"])
    .stdout.split("\n")
    .filter((name) => name !== "");
  const fetched = names.map((name) => git(where, ["remote", "get-url", "--", name]).stdout.trim());
  if (!fetched.some((url) => wanted.includes(url))) deferNow("no remote proves the ref");
  const identity = {
    version: 1,
    authority: "github.com",
    repo_path: path,
    kind: "pr",
    item_id: number,
    proof: { fetch: `github.com/${path}`, ...(urlMatch === null ? {} : { route: "pull" }) },
  };
  const parsedRemotes = fetched.map(parseGithubRemote);
  const remotes = parsedRemotes.every((item): item is string => item !== undefined)
    ? new Set(parsedRemotes)
    : undefined;
  const elsewhere = otherItems({ repo, number, alias, where, ref, path, remotes, evidence });
  const sameRow = (row: Record<string, unknown>): boolean =>
    classifyOwnRow(row, { repo, ref, path, number });
  const unverifiedReceipt = (row: Record<string, unknown>): boolean =>
    isPlainUnverifiedReceipt(row, { repo, ref, number });
  return {
    ref,
    repo,
    aliases,
    names: numbered(number),
    identity,
    elsewhere,
    sameRow,
    unverifiedReceipt,
  };
}

export function withOldRows(
  subject: Subject | undefined,
  assets: YamlMap,
  run: unknown,
  [unclaimable, flags, otherTurn]: readonly [
    boolean,
    ReadonlyMap<string, string | boolean>,
    (id: unknown) => boolean,
  ],
): Subject | undefined {
  if (subject === undefined || unclaimable || flags.has("--final-review")) return subject;
  const oldRow = oldShorthandRows(
    { ref: subject.ref, repo: subject.repo, identity: subject.identity },
    assets,
    run,
    otherTurn,
  );
  return oldRow === undefined ? subject : { ...subject, oldRow };
}

/** Python's identity admission reads an old row as unproven: it holds once the rounds reach the
 * host's cap, `preferences.review.max_rounds` whatever the repository policy says, and it follows a
 * parent link to that row from any label. */
export function requireSettledOldRows(
  subject: Subject,
  entries: readonly { row: Readonly<Record<string, unknown>> }[],
  assets: YamlMap,
): void {
  const reason = oldRowsSettled(
    {
      oldRow: subject.oldRow,
      names: subject.names,
      repo: subject.repo,
      aliases: subject.aliases,
    },
    entries,
    assets,
  );
  if (reason !== undefined) deferNow(reason);
}

/** `subjectOf` for `dispatch-check`: Python's claim strips a `.git` suffix from either spelling. */
export function dispatchSubjectOf(
  ref: string,
  repo: string,
  assets: YamlMap,
  env: DispatchEnv,
  evidence?: OtherItemEvidence,
): Subject {
  if (PULL.exec(ref)?.[1]?.endsWith(".git") === true) deferNow("ref form needs the claim rules");
  const subject = subjectOf(ref, repo, assets, env, evidence);
  const match = PULL.exec(ref);
  const [, path, number] = match ?? [];
  if (
    path === undefined ||
    number === undefined ||
    ambiguousPath(path) ||
    ref.length >= 64 ||
    transfersSet(preference(assets, "review.repo_transfers")) ||
    preference(assets, "review.legacy_item_refs") !== undefined
  )
    return subject;
  return { ...subject, numberedReview: { path, number } };
}

export function localSubjectOf(
  ref: string,
  repo: string,
  assets: YamlMap,
  env: DispatchEnv,
): Subject {
  if (env.env === undefined) deferNow("no environment");
  if (!(safeRef(ref) || localPlanRef(ref)) || ODD.test(ref))
    deferNow("ref form needs the claim rules");
  const aliases = repoAliases(assets);
  requireCanonicalRepo(repo, aliases);
  const identity = { version: 1, kind: "local", namespace: repo, local_id: ref };
  const folded = ref.toLowerCase();
  const names = (label: string): boolean =>
    label.toLowerCase().includes(folded) || cleanRef(label)?.toLowerCase() === folded;
  return { ref, repo, aliases, names, identity, elsewhere: () => undefined };
}
