// The forge CI reports land-check and the review round print (orch_landing_preflight
// `_report_forge_ci`, `_review_forge_ci`): a summary per status group, advisories for checks the
// forge described badly, and the failed checks that make the CI red.
import { shellQuote } from "../../../commands-dispatch/pycompat.ts";
import { strip } from "../../../core/yaml.ts";
import { PyOSError, PyValueError } from "./errors.ts";
import { heldOutput, isPrintableText } from "./forge-text.ts";
import { expandUser } from "./markers.ts";
import { isDict, isList } from "./py-json.ts";
import type { PyJson, PyObject } from "./py-json.ts";
import { reprJson, reprText } from "./py-repr.ts";
import { at, pyStr, sortedText } from "./py-value.ts";
import type { StateFiles } from "./state-files.ts";

type Emit = (line: string) => void;
type Env = Readonly<Record<string, string | undefined>>;
type Group = "passed" | "failed" | "skipped" | "pending";

/** `_report_forge_ci`'s result: the failed checks, the advisories (message -> fix), and red CI. */
export interface CiReport {
  readonly failures: string[];
  readonly advisories: Map<string, string>;
  readonly redCi: boolean | null;
}

const ALIASES = new Map<string, Group>([
  ["success", "passed"],
  ["failure", "failed"],
  ["error", "failed"],
  ["cancelled", "failed"],
  ["timed_out", "failed"],
  ["neutral", "skipped"],
]);
const GROUPS: readonly Group[] = ["passed", "failed", "skipped", "pending"];

/** `isinstance(name, str) and name.strip() and name.isprintable()`. */
const validName = (name: PyJson | undefined): name is string =>
  typeof name === "string" && strip(name) !== "" && isPrintableText(name);

/** `raw.casefold()` mapped through the aliases. Lower case is casefold for ASCII, and a non-ASCII
 * status JavaScript lowers into a group (only the Kelvin sign lowers to ASCII) folds there in
 * Python too; one that folds into a group only in Python stays unknown here, and its repr defers. */
function statusOf(raw: PyJson | undefined): string | undefined {
  if (typeof raw !== "string") return undefined;
  const folded = raw.toLowerCase();
  return ALIASES.get(folded) ?? folded;
}

/** What `_report_forge_ci`'s loop collects. */
interface Tally {
  readonly groups: Map<Group, Set<string>>;
  readonly failures: Set<string>;
  readonly advisories: Map<string, string>;
  unknown: boolean;
}

/** One pass of `_report_forge_ci`'s loop over the checks. */
function tally(check: PyJson, t: Tally): void {
  if (!isDict(check)) return;
  const name = check.get("name");
  if (!validName(name)) return;
  const raw = check.get("status");
  const status = statusOf(raw);
  const required = check.get("required");
  const shown = reprText(name);
  if (check.has("required") && typeof required !== "boolean") {
    const value = reprJson(required);
    t.advisories.set(
      `CI check ${shown} has invalid required value ${value}`,
      `set required to a JSON boolean for CI check ${shown} in the forge response (got ${value})`,
    );
  }
  const group = status === undefined ? undefined : t.groups.get(status as Group);
  if (group === undefined) {
    t.unknown = true;
    const value = reprJson(raw);
    t.advisories.set(
      `CI check ${shown} has unknown status ${value}`,
      `map CI check ${shown} to passed, failed, skipped, or pending in the forge response (got ${value})`,
    );
    return;
  }
  group.add(name);
  if (status === "failed" && required !== false)
    t.failures.add(required === true ? name : `${name} (required status unknown)`);
}

/** The summary line and the landing advisory; the advisory goes to `print`, which every caller
 * passes as `emit` when it asks for that advisory. */
function summarize(
  state: PyObject,
  names: (group: Group) => Set<string>,
  options: { readonly draftSkipsOnly: boolean; readonly landingAdvisory: boolean },
  emit: Emit,
): void {
  const { draftSkipsOnly, landingAdvisory } = options;
  const shown: readonly Group[] = draftSkipsOnly
    ? ["skipped"]
    : landingAdvisory
      ? GROUPS
      : ["passed", "failed", "skipped"];
  if (shown.some((group) => names(group).size > 0) || !draftSkipsOnly) {
    const head = pyStr(at(state, "head"));
    const summary = shown.map(
      (group) => `${group}: ${sortedText(names(group)).join(", ") || "none"}`,
    );
    emit(`CI at ${head}: ${summary.join("; ")}`);
  }
  if (landingAdvisory && !draftSkipsOnly && names("failed").size > 0)
    emit(
      `advisory: CI failed for ${sortedText(names("failed")).join(", ")} at ${pyStr(at(state, "head"))}`,
    );
}

/** `_report_forge_ci(state, draft_skips_only=..., landing_advisory=..., emit=...)`. */
export function reportForgeCi(
  state: PyObject,
  options: { readonly draftSkipsOnly?: boolean; readonly landingAdvisory?: boolean },
  emit: Emit,
): CiReport {
  const { draftSkipsOnly = false, landingAdvisory = false } = options;
  const checks = state.get("checks");
  const advisories = new Map<string, string>();
  if (!isList(checks) || (draftSkipsOnly && state.get("draft") !== true))
    return { failures: [], advisories, redCi: null };
  const groups = new Map(GROUPS.map((group) => [group, new Set<string>()]));
  const t: Tally = { groups, failures: new Set(), advisories, unknown: false };
  for (const check of checks) tally(check, t);
  const names = (group: Group) => groups.get(group) ?? new Set<string>();
  const green = names("passed").size > 0 && !(t.unknown || names("pending").size > 0);
  const redCi = t.failures.size > 0 ? true : green ? false : null;
  summarize(state, names, { draftSkipsOnly, landingAdvisory }, emit);
  return { failures: sortedText(t.failures), advisories, redCi };
}

/** `_review_forge_ci`'s result, the review round's `Ci` once its lines are printed. */
export interface ReviewCi {
  readonly failed: string[];
  readonly fixes: string[];
  readonly redCi: boolean | null;
}

/** The `--forge-state` file as a reviewed range's state, or the ValueError's text. */
function reviewState(
  files: StateFiles,
  env: Env,
  path: string,
  ref: string,
  head: string | null,
): PyObject | string {
  let state: PyJson;
  try {
    state = files.readJson(expandUser(path, env));
  } catch (error) {
    if (error instanceof PyOSError) return `unreadable file ${reprText(path)}`;
    if (error instanceof PyValueError) return `invalid JSON in ${reprText(path)}`;
    throw error;
  }
  if (!isDict(state)) return `expected a JSON object in ${reprText(path)}`;
  if (head === null) return `no reviewed head for ${reprText(path)}`;
  const [seen, target, checks] = [state.get("head"), state.get("target"), state.get("checks")];
  if (seen !== head) return `head ${reprJson(seen)} does not match reviewed head ${head}`;
  if (target !== ref)
    return `target ${reprJson(target)} does not match reviewed ref ${reprText(ref)}`;
  if (!isList(checks)) return `checks value ${reprJson(checks)} is not a list`;
  return state;
}

/** `_review_forge_ci(core, path, ref, head, emit=...)`. Its lines wait until no step can defer
 * (#1646 F1). */
export const reviewForgeCi = (
  files: StateFiles,
  env: Env,
  path: string | null,
  ref: string,
  head: string | null,
  emit: Emit,
): ReviewCi => heldOutput(emit, (held) => review(files, env, [path, ref, head], held));

function review(
  files: StateFiles,
  env: Env,
  [path, ref, head]: readonly [string | null, string, string | null],
  emit: Emit,
): ReviewCi {
  if (path === null) return { failed: [], fixes: [], redCi: null };
  const state = reviewState(files, env, path, ref, head);
  if (typeof state === "string") {
    emit(`advisory: --forge-state ignored (${state})`);
    const exact = head === null || head === "" ? "the commit passed with --head" : head;
    const fix = `pass --forge-state ${shellQuote(path)} with a readable JSON object for ${reprText(ref)} at ${exact} and a checks array`;
    return { failed: [], fixes: [fix], redCi: null };
  }
  const { failures, advisories, redCi } = reportForgeCi(state, {}, emit);
  for (const message of advisories.keys()) emit(`advisory: ${message}`);
  return { failed: failures, fixes: [...advisories.values()], redCi };
}
