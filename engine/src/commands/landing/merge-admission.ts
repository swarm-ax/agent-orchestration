import { defer, type Row } from "../review/node-round-helpers.ts";
import { isCommitSha, uniqueMergeBase } from "../review/refs.ts";
import { validateLandArgs } from "../review/round-land.ts";
import * as effects from "./git-effects.ts";
import { mergeUpdate, probeReplay } from "./replay-probe.ts";

const unsafe = String.raw`^(extensions\.partialclone|remote\..*\.(promisor|partialclonefilter)|merge\..*\.driver|filter\..*\.(clean|smudge|process))$`;
const unsupported = (): never => defer("review scope");

export function isolatedGit(cwd: string, env: effects.Env): ReturnType<typeof effects.effectsGit> {
  if (env["GIT_CONFIG"] !== undefined) return unsupported();
  const git = effects.effectsGit({ cwd, env });
  if (git(["config", "--name-only", "--get-regexp", unsafe]).code !== 1) return unsupported();
  return git;
}

// Do this even before checkout inspection: a status or diff may consult a clean filter.
export function precheckMergeGit(a: Row, cwd: string, env: effects.Env): void {
  if (a.land !== true || typeof a.merge_from !== "string" || validateLandArgs(a)) return;
  const root = typeof a.repo_dir === "string" && a.repo_dir !== "" ? a.repo_dir : cwd;
  if (!root.startsWith("/")) return unsupported();
  isolatedGit(root, env);
}
export function precheckMergeRange(a: Row, cwd: string, env: effects.Env): void {
  if (typeof a.merge_from !== "string") return;
  const git = isolatedGit(cwd, env);
  const shallow = git(["rev-parse", "--is-shallow-repository"]);
  if (shallow.code !== 0 || shallow.text.trim() !== "false") return unsupported();
  const [base, head, ...extra] = a.merge_from.split("..");
  if (
    base === undefined ||
    head === undefined ||
    extra.length ||
    typeof a.base !== "string" ||
    typeof a.head !== "string"
  )
    return unsupported();
  const old = { base, head },
    next = { base: a.base, head: a.head };
  if (![base, head, next.base, next.head].every(isCommitSha)) return unsupported();
  if (!mergeUpdate(git, old, next) || uniqueMergeBase(git, head, next.base) !== base)
    return unsupported();
  if (!effects.detectMergeCommitEffects(git, { commits: [next.head] }).isolated)
    return unsupported();
  if (!effects.detectDiffEffects(git, { from: head, to: next.head }).isolated) return unsupported();
  if (
    !effects.detectReplayEffects(git, {
      mergeBase: base,
      ours: next.base,
      theirs: head,
      target: next.head,
    }).isolated
  )
    return unsupported();
  if (probeReplay(git, old, next) === undefined) return unsupported();
}

interface View {
  get(key: string): unknown;
  has(key: string): boolean;
}
type History = { accept: (row: View) => boolean; complete: () => boolean };
export function mergeHistory(a: Row, record: Row): History | undefined {
  if (typeof a.merge_from !== "string") return undefined;
  if (
    a.wait_checks === true ||
    typeof a.attestation === "string" ||
    typeof a.selection === "string"
  )
    return unsupported();
  if (
    a.base !== record.base ||
    a.head !== record.head ||
    a.result !== "clean" ||
    (typeof a.target === "string" && a.target !== record.ref)
  )
    return unsupported();
  const [base, head] = a.merge_from.split("..");
  const authors = new Set<string>();
  let source = false,
    retry = false;
  function acceptReview(row: View, old: boolean) {
    if (
      row.get("event") !== "review-round" ||
      row.has("delta_from") ||
      row.has("resolves") ||
      row.has("cap_decision")
    )
      return false;
    if (old) {
      if (source || row.get("result") !== "clean" || row.get("role") !== "reviewer") return false;
      source = true;
      return true;
    }
    // A blocking review that arrived during the first attempt must still block a retry.
    if (retry) return row.get("result") === "findings" && !row.has("scope");
    retry =
      source &&
      row.get("scope") === "merge-resolution" &&
      row.get("run_id") === record.run_id &&
      row.get("old_base") === base &&
      row.get("old_head") === head;
    return retry;
  }
  return {
    complete: () => source && authors.size === 2,
    accept(row) {
      if (row.get("repo") !== record.repo || row.get("ref") !== record.ref) return false;
      const old = row.get("base") === base && row.get("head") === head;
      const cur = row.get("base") === record.base && row.get("head") === record.head;
      if (!old && !cur) return false;
      if (row.get("event") === "implementation") {
        const key = old ? "old" : "current";
        if (authors.has(key) || row.get("role") !== "implementer") return false;
        authors.add(key);
        return true;
      }
      return acceptReview(row, old);
    },
  };
}
