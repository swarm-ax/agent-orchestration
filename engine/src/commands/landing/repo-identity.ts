// The repository a landing records under: `_landing_repo_identity` and the identity steps of
// `_landing_policy_body` up to the repository identity hold (cases L3.3-L3.9, L3.N1-L3.N5).
import { shellQuote } from "../../commands-dispatch/pycompat.ts";
import { runGit, spawnUtf8Exec, strip, type YamlMap } from "../../core/entry.ts";
import type { Now } from "../../reviewer-selection/quota.ts";
import { committedRepoHistory } from "../review/foreign-rows.ts";
import { landCheckCommand, optStr, type LandArgs } from "./command.ts";
import { forgeRef } from "./forge-item.ts";
import { aliasRepo, repoAliases, repoKey, validRepoName, type Aliases } from "./identity.ts";
import type { LandingAdapter, PolicyFacts, Prepared, ReadJson, Target } from "./ports.ts";
import type { PolicyFields, Signal } from "./signal.ts";
import { HOLD, hold, stop, type LandingStop } from "./stop.ts";

/** The signal and queue inputs with what `_landing_inputs` hands the policy; one shape, as scriptc needs. */
export type PolicyInput = {
  readonly a: LandArgs;
  readonly replay: LandArgs;
  readonly assets: YamlMap;
  readonly policy: PolicyFields;
  readonly prepared: Prepared | null;
  readonly adapter: LandingAdapter | null;
  readonly readJson: ReadJson;
  readonly emit: (line: string) => void;
  readonly rawAssets: YamlMap;
  readonly receiptMode: boolean;
  readonly localTip: string | null;
  /** `loaded`: the target policy is `policy`; `identity` is the policy at the identity tip. */
  readonly loaded: { readonly invalid: boolean; readonly identity: PolicyFields };
  /** A direct forge request with a different project label, before checkout or gate writes. */
  projectConflict?(requested: string): LandingStop | undefined;
  /** Present when called from `landingInputs` / real checkout (absent in faked policy oracle tests). */
  readonly target?: Target;
  readonly facts: PolicyFacts;
};

export type RepoIdentity = {
  readonly ref: string;
  readonly now: Now;
  readonly aliases: Aliases;
  readonly repo: string | null;
  /** `expected_repo`: the checkout's own name; `fixed_repo` is whether it is known. */
  readonly expected: string | null;
  readonly names: ReadonlySet<string>;
  readonly trustedNames: ReadonlySet<string>;
};

export const blank = (name: string | null): boolean => (name ?? "") === "";

/** `_landing_repo_identity`: the name and where it came from. */
export function landingRepoIdentity(input: PolicyInput): readonly [string | null, string] {
  const declared = input.loaded.identity["Repo-name"];
  const name = typeof declared === "string" ? declared : null;
  if (optStr(input.replay, "base") !== undefined) return [name, "checkout Repo-name"];
  const item = input.prepared?.item;
  if (!blank(name) && (item !== undefined || input.localTip !== null))
    return [name, "base-tip Repo-name"];
  if (item !== undefined)
    return [item.repo.slice(item.repo.lastIndexOf("/") + 1), "forge repository name"];
  if (input.localTip !== null) return [input.facts.projectRepoName(), "checkout Repo-name"];
  return [name, "checkout Repo-name"];
}

/** The router's admission and the name it leaves; a stop when it holds or the checkout is unreadable. */
function admittedName(input: PolicyInput, requested: string | null, aliases: Aliases) {
  const { a, facts } = input;
  let [name] = landingRepoIdentity(input);
  if (requested !== null && !blank(name) && requested !== aliasRepo(name, aliases)) {
    const conflict = input.projectConflict?.(requested);
    if (conflict !== undefined) return conflict;
  }
  const held = facts.router.admissionHold(requested ?? name);
  if (held !== null && held !== "") {
    const conflict = a["plan"] === true && facts.router.bundle()?.labelConflict === true;
    return stop(held, conflict ? 0 : 3);
  }
  const bundle = facts.router.bundle();
  if (bundle !== null && blank(name)) name = bundle.resolvedProject;
  if (requested !== null && blank(name)) {
    if (!facts.isWorkTree())
      return hold("checkout-unreadable", HOLD + "pass a git checkout with --repo-dir");
    name = facts.logRepo(aliases);
  }
  return { name };
}

type Names = { readonly names: Set<string>; readonly trustedNames: Set<string> };

/** `checkout_identity`, the expected name and the `ref_rows` keys, aliased; the inferred names are untrusted. */
function checkoutNames(input: PolicyInput, ref: string, signal: Signal, expected: string | null) {
  const aliases = repoAliases(input.assets);
  const baseTip = input.prepared === null ? input.localTip : input.prepared.state.base;
  const checkout = input.facts.checkoutIdentity(baseTip, aliases);
  const names = new Set(checkout.names);
  if (!blank(expected)) names.add(expected ?? "");
  const strict = signal.signal !== "none" || optStr(input.a, "base") !== undefined;
  const rows = input.facts.ledgerRepos(ref, strict, signal.signal);
  if (rows === null) return hold("review-ledger", HOLD + "restore access to the review ledger");
  for (const value of [...names, ...rows]) names.add(value).add(aliasRepo(value, aliases) ?? value);
  const trustedNames = new Set(names);
  for (const value of checkout.inferred) names.add(value);
  return { names, trustedNames };
}

const GIT_PREFIX = [
  "--no-replace-objects",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.hooksPath=/dev/null",
];

function checkoutGit(cwd: string): Parameters<typeof committedRepoHistory>[1] {
  const env = {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    GIT_ALLOW_PROTOCOL: "",
    GIT_NO_LAZY_FETCH: "1",
    GIT_OPTIONAL_LOCKS: "0",
  };
  return (args, input) =>
    runGit(spawnUtf8Exec, [...GIT_PREFIX, ...args], {
      cwd,
      env,
      keepEnv: Object.keys(env),
      ...(input ? { input } : {}),
    });
}

function incompleteHistoryHold(input: PolicyInput, aliases: Aliases): LandingStop | undefined {
  const root = optStr(input.a, "repo");
  if (input.target === undefined || root === undefined) return undefined;
  const baseTip = input.prepared === null ? input.localTip : input.prepared.state.base;
  const history = committedRepoHistory(root, checkoutGit(root), baseTip, aliases);
  if (history.complete) return undefined;
  const isPlan = input.a["plan"] === true;
  const rc = isPlan ? 1 : 3;
  if (history.shallow) {
    const repoArg = shellQuote(optStr(input.a, "_repo_spelling") ?? root);
    const retry = landCheckCommand(input.replay, isPlan ? ["--plan"] : []);
    return stop(
      `${HOLD}cannot verify Repo-name history in a shallow clone; run git -C ${repoArg} fetch --unshallow && ${retry}`,
      rc,
    );
  }
  if (history.ambiguousRepoName) {
    const where = history.ambiguousCommit ?? "HEAD";
    return stop(
      `${HOLD}ambiguous Repo-name in policy history at commit ${where}; fix the duplicate or invalid Repo-name declaration or use the canonical project name`,
      rc,
    );
  }
  const where = history.unreadableCommit;
  const detail = where === null ? "policy history" : `policy at commit ${where}`;
  return stop(
    `${HOLD}unreadable ${detail}; restore readable Repo-name history or use the canonical project name`,
    rc,
  );
}

/** The identity steps of `_landing_policy_body`, through the `repo-identity` hold. */
export function repoIdentity(input: PolicyInput, signal: Signal): RepoIdentity | LandingStop {
  const { a, facts } = input;
  const item = input.prepared?.item;
  const ref = item === undefined ? facts.checkoutRef(optStr(a, "ref") ?? "") : forgeRef(item);
  const now = facts.now();
  const aliases = repoAliases(input.assets);
  const explicit = optStr(a, "repo_name");
  if (explicit !== undefined && !validRepoName(strip(explicit)))
    return hold("repo-name", HOLD + "pass a canonical repository name or alias with --repo-name");
  const requested = explicit === undefined ? null : aliasRepo(repoKey(explicit), aliases);
  const found = admittedName(input, requested, aliases);
  if ("rc" in found) return found;
  const expected = aliasRepo(found.name, aliases);
  const known: Names | LandingStop = checkoutNames(input, ref, signal, expected);
  if ("rc" in known) return known;
  if (requested !== null && !blank(expected) && requested !== expected) {
    const incomplete = incompleteHistoryHold(input, aliases);
    if (incomplete !== undefined) return incomplete;
    const action = `ask the owner to decide whether to map ${strip(explicit ?? "")} to ${expected ?? ""} in preferences.ledger.repo_aliases`;
    return Object.assign({}, hold("repo-identity", action), {
      gate: { repo: expected, now: now.ms, grants: {} },
    });
  }
  const declared = aliasRepo(input.loaded.identity["Repo-name"], aliases);
  const repo =
    [requested, expected, declared].find((name) => !blank(name)) ?? facts.logRepo(aliases);
  if (!blank(repo)) for (const set of Object.values(known)) set.add(repo ?? "");
  return { ref, now, aliases, repo, expected, ...known };
}
