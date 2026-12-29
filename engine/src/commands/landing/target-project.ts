// The pure decisions of `orch_gate_target` (X2): which remote names the target, and what one remote's Git
// facts say about its target branch. The fact reader (B5x-2) gathers `TargetFacts`; `target-admit.ts` holds.
import { shellQuote } from "../../commands-dispatch/pycompat.ts";
import { compareCodePoints } from "../../commands-ledger/history-shared.ts";
import { shown } from "../../supervision/text.ts";
import { truthy } from "../review/projection.ts";
import type { JsonObject, Target, TipPolicy } from "./ports.ts";
import { hasNonEscapeSurrogate, renamedRemote, shellWord, shownRemote } from "./remote-name.ts";

/** `orch_gate_target.Facts`: what Git says about one remote's target branch; `policy` is parsed. */
export type TargetFacts = {
  readonly remote: string;
  readonly branch: string | null;
  /** The branch is the forge item's `base_ref`. */
  readonly named: boolean;
  readonly tip: string | null;
  readonly base: string | null;
  readonly containsBase: boolean;
  readonly containsHead: boolean;
  readonly baseOnHead: boolean;
  readonly policy: JsonObject;
  readonly error: string;
  readonly local: string | null;
  readonly localReadFailed?: boolean;
  readonly authority: string | null;
  readonly compatibilityWarnings: readonly string[];
  readonly skillHold: string | null;
  /** Restores the tip's tree or policy file when Git cannot read them. */
  readonly refetch: string;
};

const POST_CAP = "Review-options.post_cap_fix_review";

/** `_policy`'s error text for an invalid tip policy, else "". */
export function policyError(loaded: TipPolicy, detail: boolean): string {
  const { errors, invalidFields, fields } = loaded;
  if (errors.length === 0) return "";
  const names = invalidFields.toSorted(compareCodePoints).join(", ");
  let error = `repair ${names === "" ? (loaded.sourceRel ?? "unreadable file") : names} in repo policy`;
  if (errors.some((message) => message.includes(POST_CAP)))
    error = `set ${POST_CAP} to "never" or "once" on the target and retry`;
  const options = Object.hasOwn(fields, "Review-options") ? fields["Review-options"] : undefined;
  if (detail && options !== undefined) error += ": " + shown(options, 160);
  if (invalidFields.length === 0) error = "repair live base policy: " + shown(errors[0] ?? "", 160);
  return error;
}

/** A `--head` that is not a commit: its value and shape (empty, tree, blob, absent or other). */
export type UnresolvedHead = readonly [value: string, shape: string];

/** `Target(remote, head, base)` with the NamedTuple defaults. */
export const blankTarget = (
  remote: string | null,
  head: string | null,
  base: string | null,
): Target => ({
  remote,
  head,
  base,
  branch: null,
  tip: null,
  fresh: false,
  policy: {},
  error: "",
  warnings: [],
  reason: "",
  fix: "",
  setup: "",
  kind: "",
  moved: false,
  adapter: false,
  resolve: "",
  ask: "",
  capPolicy: {},
  skillHold: null,
  rangeError: "",
  timedOut: false,
});

/** `_git_fix`: a `git -C ROOT ...` command line. */
export const gitFix = (root: string, args: readonly string[]): string =>
  ["git", "-C", root, ...args].map(shellQuote).join(" ");

/** `Facts.moved`: the local remote-tracking ref is missing or differs from the authoritative SHA. */
export function factsMoved(facts: TargetFacts): boolean {
  const { authority } = facts;
  if (authority === null) return false;
  const local = facts.local ?? "";
  return local.toLowerCase() !== authority.toLowerCase();
}

/** `remote_choice`: the forge URL match, then the preference, then origin or the sole remote. */
export function remoteChoice(
  names: readonly string[],
  preferred: string | null,
  matches: readonly string[],
): readonly [remote: string | null, anchored: boolean] {
  if (matches.length > 0) {
    if (matches.length === 1) return [matches[0] ?? null, false];
    return [preferred !== null && matches.includes(preferred) ? preferred : null, false];
  }
  if (preferred !== null && names.includes(preferred)) return [preferred, false];
  if (names.includes("origin")) return ["origin", true];
  return [names.length === 1 ? (names[0] ?? null) : null, true];
}

// Copy onto a fresh object to preserve the target field order across dynamic projections in scriptc.
function containedHead(target: Target, facts: TargetFacts, fetch: string, root: string): Target {
  const reason = `head already in target ${facts.branch ?? ""} of ${facts.remote}`;
  const head = Object.assign({}, target, { kind: "head", reason });
  if (target.moved)
    return Object.assign({}, head, { fix: fetch, warnings: [`${reason}; run ${fetch}`] });
  if (facts.named) {
    const hint = "rerun with --adapter github to read the live base branch";
    return Object.assign({}, head, { adapter: true, warnings: [`${reason}; ${hint}`] });
  }
  const setHead = gitFix(root, ["remote", "set-head", facts.remote, "--auto"]);
  const fix = `${gitFix(root, ["fetch", facts.remote])} && ${setHead}`;
  const warning = `${reason}; run ${fix}, or rerun with --adapter github`;
  return Object.assign({}, head, { fix, adapter: true, warnings: [warning] });
}

function readTip(target: Target, facts: TargetFacts, ref: string, fetch: string): Target {
  const errors = facts.error === "" ? [] : [facts.error];
  const warnings = [...facts.compatibilityWarnings, ...errors];
  const read = Object.assign({}, target, {
    tip: facts.tip,
    policy: facts.policy,
    error: facts.error,
    warnings,
  });
  if (!facts.containsBase) {
    const reason = `target ${ref} does not contain the review base`;
    const note = facts.baseOnHead
      ? `${reason}; run ${fetch}`
      : `${reason}, which is not an ancestor of --head either, so the checkout policy applies`;
    return Object.assign({}, read, {
      kind: "stale",
      reason,
      fix: fetch,
      warnings: [...warnings, note],
    });
  }
  if (!target.moved) return Object.assign({}, read, { fresh: true });
  const tip = (facts.authority ?? "").slice(0, 12);
  const reason = truthy(facts.local)
    ? `local ${ref} differs from the target tip ${tip}`
    : `target ${ref} is not fetched`;
  const note = `${reason}; run ${fetch}`;
  return Object.assign({}, read, {
    fresh: true,
    kind: "moved",
    reason,
    fix: fetch,
    warnings: [...warnings, note],
  });
}

/** `project_target`: whether one remote's facts name a fresh target; other branches never count. */
export function projectTarget(facts: TargetFacts, head: string | null, root: string): Target {
  const { remote, branch } = facts;
  const target = Object.assign({}, blankTarget(remote, head, facts.base), {
    branch,
    moved: factsMoved(facts),
  });
  if (branch === null || branch === "") {
    const setHead = gitFix(root, ["remote", "set-head", remote, "--auto"]);
    const fix = `${gitFix(root, ["fetch", remote])} && ${setHead}`;
    const [dir, name] = [shellQuote(root), shellQuote(remote)];
    const setup = `cd ${dir} && git fetch ${name} && git remote set-head ${name} --auto`;
    const reason = `default branch of ${remote} is unknown`;
    const warnings = [`target ${reason}; run ${fix}`];
    return Object.assign({}, target, { kind: "default", reason, fix, setup, warnings });
  }
  const ref = `${remote}/${branch}`;
  const fetch = gitFix(root, ["fetch", remote, branch]);
  if (!truthy(facts.tip)) {
    const reason = `target ${ref} is not fetched`;
    return Object.assign({}, target, {
      kind: "fetch",
      reason,
      fix: fetch,
      setup: fetch,
      warnings: [`${reason}; run ${fetch}`],
    });
  }
  const tipped = Object.assign({}, target, { skillHold: facts.skillHold });
  if (facts.containsHead) return containedHead(tipped, facts, fetch, root);
  if (facts.refetch !== "") {
    const reason = `cannot read the policy of target ${ref}: its objects are missing from this checkout`;
    const warning = `target unknown: ${reason}, so the checkout policy applies; run ${facts.refetch}`;
    return Object.assign({}, tipped, {
      kind: "unreadable",
      reason,
      fix: facts.refetch,
      warnings: [warning],
    });
  }
  return readTip(tipped, facts, ref, fetch);
}

/** `project_head`: the hold for a `--head` that is not a commit. */
export function projectHead(remote: string, root: string, value: string, shape: string): Target {
  let reason = `--head ${value} is not a commit in this checkout`;
  if (shape === "empty") reason = "--head is empty";
  else if (shape === "tree" || shape === "blob")
    reason = `--head ${value} is a ${shape}, not a commit`;
  const warnings = [`target unknown: ${reason}, so the checkout policy applies`];
  const target = Object.assign({}, blankTarget(remote, null, null), {
    kind: "unresolved",
    reason,
    warnings,
  });
  if (shape === "tree") {
    const commit = gitFix(root, ["rev-parse", "--verify", "HEAD^{commit}"]);
    const tree = `${gitFix(root, ["rev-parse", "--verify"])} "$commit^{tree}"`;
    const test = `test "$(${tree})" = ${shellQuote(value)}`;
    const resolve = `REVIEW_HEAD=$(commit=$(${commit}) && ${test} && echo "$commit")`;
    return Object.assign({}, target, { ask: "commit that tree", resolve });
  }
  if (shape === "absent")
    return Object.assign({}, target, { fix: gitFix(root, ["fetch", remote, value]) });
  if (shape === "other") {
    const commit = gitFix(root, ["rev-parse", "--verify", "--end-of-options", `${value}^{commit}`]);
    return Object.assign({}, target, { resolve: `REVIEW_HEAD=$(${commit})` });
  }
  return Object.assign({}, target, { ask: "set REVIEW_HEAD to the reviewed commit SHA" });
}

/** `_follow`: take the redirected projection, but keep what the anchor's facts established. */
export function follow(anchor: Target, chosen: Target, other: string): Target {
  const where = `${anchor.remote ?? "None"}/${anchor.branch ?? "None"}`;
  const labelled = anchor.error === "" ? "" : `${anchor.error} at ${where}`;
  const carried = anchor.warnings.map((warning) => (warning === anchor.error ? labelled : warning));
  const result = Object.assign({}, chosen, {
    warnings: [...carried, ...chosen.warnings],
    error: chosen.error === "" ? labelled : chosen.error,
    skillHold: truthy(chosen.skillHold) ? chosen.skillHold : anchor.skillHold,
  });
  if (!anchor.moved && anchor.kind !== "stale") return result;
  const reason = `${anchor.reason} (its Prod-remote chose ${other})`;
  return Object.assign({}, result, {
    kind: "moved",
    moved: true,
    adapter: false,
    fix: anchor.fix,
    reason,
  });
}

/** The inputs of `project_remote`; `facts` holds the remotes gathered so far. */
export type RemoteInput = {
  readonly names: readonly string[];
  readonly preferred: string | null;
  readonly matches: readonly string[];
  readonly facts: ReadonlyMap<string, TargetFacts>;
  readonly head: string | null;
  readonly root: string;
  readonly repo?: string | null | undefined;
  readonly unresolved?: UnresolvedHead | null | undefined;
};

function noRemote(input: RemoteInput, warnings: readonly string[]): Target {
  const { repo, root } = input;
  let setup = "";
  if (truthy(repo)) {
    const url = shellQuote(`https://${repo}.git`);
    setup = `cd ${shellQuote(root)} && git remote add forge ${url} && git fetch forge && git remote set-head forge --auto`;
  }
  const unknown =
    "target unknown: the checkout has no remote, so the checkout policy applies; " +
    "add the target repository as a remote or use a forge adapter";
  const reason = "determine the target tip: add a matching remote or use a forge adapter";
  return Object.assign({}, blankTarget(null, input.head, null), {
    warnings: [...warnings, unknown],
    setup,
    kind: "no-remote",
    reason,
  });
}

const unknownRemote = (head: string | null, reason: string, warnings: readonly string[]): Target =>
  Object.assign({}, blankTarget(null, head, null), {
    kind: "remote",
    reason,
    warnings: [...warnings, `target remote unknown; ${reason}`],
  });

/** The anchored remote's `Prod-remote` redirect: the result, or the next remote whose facts it needs. */
function redirect(input: RemoteInput, remote: string, result: Target): Target | string {
  const other =
    result.tip === null || result.tip === "" ? null : (result.policy["Prod-remote"] ?? null);
  if (other !== null && typeof other !== "string")
    return unknownRemote(input.head, "repair Prod-remote in repo policy", []);
  if (other === null || other === "" || other === remote) return result;
  if (!input.names.includes(other)) {
    const warning = `Prod-remote ${other} is absent, using ${remote}`;
    return Object.assign({}, result, { warnings: [warning, ...result.warnings] });
  }
  const facts = input.facts.get(other);
  if (facts === undefined) return other;
  let redirected = projectTarget(facts, input.head, input.root);
  if (truthy(redirected.tip) && redirected.policy["Prod-remote"] !== other) {
    const reason = `${remote} redirects to unconfirmed ${other}; set preferences.prod_remote`;
    redirected = unknownRemote(input.head, reason, []);
  }
  return follow(result, redirected, other);
}

/** `project_remote`: the projection, or the name of the next remote whose facts are needed. */
export function projectRemote(input: RemoteInput): Target | string {
  const { names, preferred, matches, head } = input;
  const [remote, anchored] = remoteChoice(names, preferred, matches);
  const skipped = truthy(preferred) && !names.includes(preferred ?? "") && matches.length === 0;
  const warnings = skipped ? [`preferences.prod_remote ${preferred} is absent, skipping it`] : [];
  if (names.length === 0) return noRemote(input, warnings);
  if (remote === null || remote === "") {
    const choices = matches.length > 0 ? matches : names;
    if (choices.some(hasNonEscapeSurrogate))
      return unknownRemote(
        head,
        "rename the remote with an invalid UTF-8 name and rerun land-check",
        warnings,
      );
    return unknownRemote(
      head,
      `set preferences.prod_remote to one of ${choices.map(shownRemote).join(", ")}`,
      warnings,
    );
  }
  if (!remote.isWellFormed()) {
    if (hasNonEscapeSurrogate(remote))
      return unknownRemote(
        head,
        "rename the remote with an invalid UTF-8 name and rerun land-check",
        warnings,
      );
    const fix = `${gitFix(input.root, ["remote", "rename"])} ${shellWord(remote)} ${shellQuote(renamedRemote(remote, names))}`;
    const reason = `the name of remote ${shownRemote(remote)} is not valid UTF-8`;
    return Object.assign({}, blankTarget(null, head, null), {
      kind: "remote",
      reason,
      fix,
      warnings: [
        ...warnings,
        `target remote unknown; ${reason}, so the checkout policy applies; run ${fix}`,
      ],
    });
  }
  if (input.unresolved) return projectHead(remote, input.root, ...input.unresolved);
  const facts = input.facts.get(remote);
  if (facts === undefined) return remote;
  const projected = projectTarget(facts, head, input.root);
  const result = anchored ? redirect(input, remote, projected) : projected;
  if (typeof result === "string") return result;
  return Object.assign({}, result, { warnings: [...warnings, ...result.warnings] });
}
