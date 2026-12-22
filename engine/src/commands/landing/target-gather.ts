// `orch_gate_target.gather` (X2, cases T-G1-T-G5, T-G10, T-G13): resolve the review range, read the facts
// of each remote the projection names and return the target. It never throws but `Defer`: a failure is an
// unknown target, which only land-check holds on.
import { preference } from "../../core/assets.ts";
import type { YamlMap } from "../../core/yaml.ts";
import { truthy } from "../review/projection.ts";
import { isCommitSha, reviewCommit } from "../review/refs.ts";
import { Defer } from "../review/report-text.ts";
import { optStr } from "./command.ts";
import type { LandArgs } from "./command.ts";
import { parseForgeItem } from "./forge-item.ts";
import type { Target } from "./ports.ts";
import {
  faithfulGit,
  gatherFacts,
  headShape,
  rangeError,
  remoteNames,
  unreadableTarget,
} from "./target-facts.ts";
import type { FactReader } from "./target-facts.ts";
import { projectRemote } from "./target-project.ts";
import type { TargetFacts } from "./target-project.ts";

type State = Readonly<Record<string, unknown>>;

export type GatherInput = FactReader & {
  readonly a: LandArgs;
  readonly assets: YamlMap;
  /** The live range, else null: `--forge-state` is read when it names this range. */
  readonly state: State | null;
  /** `a._snapshot_tip = tip`: with `a._coordinates`, review-round records the forge base. */
  readonly snapshotTip: (tip: string) => void;
};

const isMap = (value: unknown): value is State =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** `_review_state`: the `--forge-state` JSON when it names this head, target and a base branch. */
function reviewState(input: GatherInput, head: string | null, ref: string): State {
  const path = optStr(input.a, "forge_state");
  if (path === undefined || path === "") return {};
  let data: unknown;
  try {
    data = input.ports.readState(path);
  } catch (error) {
    // Python's `except (ValueError, OSError, RecursionError)`: no state. Its TypeError reaches
    // `gather`'s unknown target, and a `Defer` propagates.
    if (error instanceof Defer || error instanceof TypeError) throw error;
    return {};
  }
  if (!isMap(data) || (data["head"] ?? null) !== head || data["target"] !== ref) return {};
  const baseRef = data["base_ref"];
  return typeof baseRef === "string" && baseRef !== "" ? data : {};
}

/** `_forge_base`: the live base SHA when the state names a base branch. */
function forgeBase(state: State): string | null {
  const base = truthy(state["base_ref"]) ? state["base"] : null;
  if (typeof base !== "string") return null;
  const lower = base.toLowerCase();
  return isCommitSha(lower) ? lower : null;
}

function text(value: unknown, name: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw new Defer(`${name} is not a string`);
  return value;
}

/** T-G1, T-G2: the reviewed head (an empty `--head` is not HEAD) and an explicit `--base`. */
function reviewed({ a, git }: GatherInput) {
  const value = optStr(a, "head") ?? "HEAD";
  const head = value === "" ? null : (reviewCommit(git, value) ?? null);
  const given = optStr(a, "base");
  const supplied = given === "HEAD" ? undefined : given;
  const base = supplied === undefined ? null : (reviewCommit(git, supplied) ?? null);
  return { value, head, supplied, base };
}

/** T-G3: the live range or `--forge-state`, its base SHA and the forge item it names. */
function forged(input: GatherInput, head: string | null) {
  const ref = optStr(input.a, "ref") ?? "";
  const given = input.state;
  const state = given !== null && truthy(given) ? given : reviewState(input, head, ref);
  const authority = forgeBase(state);
  if (truthy(input.a["_coordinates"]) && authority !== null) input.snapshotTip(authority);
  const target = text(truthy(state["target"]) ? state["target"] : ref, "target") ?? "";
  return { state, authority, item: parseForgeItem(target) };
}

/** `_resolve_target`: the projection over the remotes' facts, with the cap policy and range error. */
function resolveTarget(input: GatherInput): Target {
  const { a, git, root } = input;
  const { value, head, supplied, base } = reviewed(input);
  const { state, authority, item } = forged(input, head);
  const names = remoteNames(git);
  const matches = item === undefined ? [] : input.ports.forgeRemotes(item.repo, names);
  const preferred = text(preference(input.assets, "prod_remote"), "preferences.prod_remote");
  const unresolved = head === null ? headShape(git, value) : null;
  const facts = new Map<string, TargetFacts>();
  const baseRef = text(state["base_ref"], "base_ref");
  const gather = { head, base, baseRef, authority, detail: a["text_only"] === true };
  const repo = item?.repo ?? null;
  const remotes = { names, preferred, matches, facts, head, root, repo, unresolved };
  let decision = projectRemote(remotes);
  while (typeof decision === "string") {
    facts.set(decision, gatherFacts(input, decision, gather));
    decision = projectRemote(remotes);
  }
  const observed = decision.remote === null ? undefined : facts.get(decision.remote);
  if (decision.kind === "head" && observed !== undefined && observed.error === "")
    decision = { ...decision, capPolicy: observed.policy };
  // An explicit --base that Git cannot relate to --head is not an omitted one.
  const error =
    supplied !== undefined && head !== null ? rangeError(input, supplied, base, head) : "";
  return error === "" ? decision : { ...decision, rangeError: error };
}

/** `gather`: the target; a failure becomes an unknown target with a warning. */
export function gatherTarget(input: GatherInput): Target {
  try {
    return resolveTarget({ ...input, git: faithfulGit(input.git, input.root) });
  } catch (error) {
    if (error instanceof Defer || !(error instanceof Error)) throw error;
    return unreadableTarget(error);
  }
}
