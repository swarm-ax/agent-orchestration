// `orch_identity_admission.validate_effect` (B7): the guard every landing write passes right before
// its effect. Python's body is the identity admission layer the retire table retires (§4 no. 4):
// the change's shadow-router state, the bundle it rebuilds and the file stamps it took at
// admission. The port keeps its pure drift check, a `--head` the live range does not carry, and
// its policy check over the assets land-check reads: those values, read again right before the
// effect, must equal the ones it decided from, a file it cannot read holds, and so does a changed
// file whose values land-check reads hold a number, which the engine cannot tell an int from a
// float in. A live range that
// moved, closed, went draft or changed its linked issue set holds before this guard, in
// `verify_live_range` or the read itself (B6f2). Not detected: a change in `.git`, the checkout's
// `AGENTS.md` or `.agents/orchestration.md`, assets values land-check does not read, or the
// ledger's identity evidence.
import { parseYaml, preference } from "../../../core/entry.ts";
import type { YamlMap, YamlValue } from "../../../core/entry.ts";
import { optStr } from "../command.ts";
import type { LandArgs } from "../command.ts";
import { PyValueError } from "./errors.ts";
import type { PyObject } from "./py-json.ts";

/** The `ValueError` `validate_effect` raises when the range drifted after admission. */
export const IDENTITY_CHANGED =
  "identity evidence changed before admission; repeat the original command";

/** The assets text land-check decided from, and the same file read again before the effect. */
export interface DecidedAssets {
  readonly decided: string;
  /** Reads the file's text as land-check read it; throws when it cannot. */
  readonly read: (a: LandArgs) => string;
}

/** The `preferences` subtrees land-check reads; any change within one holds. */
const READ = [
  "review",
  "landing",
  "land_hold_hours",
  "worktrees",
  "prod_remote",
  "ledger.repo_aliases",
];

/** One text per value, equal only for equal values: mappings by sorted key, as `sort_keys`;
 * `numbers` learns whether one was a number. */
function canonical(value: YamlValue | undefined, numbers: { seen: boolean }): string {
  if (value === undefined) return "-";
  if (typeof value === "number") numbers.seen = true;
  if (typeof value === "number") return `n${String(value)}`;
  const inner = (item: YamlValue | undefined) => canonical(item, numbers);
  if (Array.isArray(value)) return `[${value.map(inner).join(",")}]`;
  if (!(value instanceof Map)) return JSON.stringify(value);
  const keys = [...value.keys()].sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${inner(value.get(key))}`).join(",")}}`;
}

/** The values of `text`'s assets land-check reads, read as Python's loader reads them, with
 * whether one is a number; undefined when the text is not a mapping. `policy_revision` drops a
 * top-level null. */
function landingView(text: string): { view: string; numbers: boolean } | undefined {
  let assets: YamlValue;
  try {
    assets = parseYaml(text, { pythonNumerals: true });
  } catch {
    return undefined;
  }
  if (assets !== null && !(assets instanceof Map)) return undefined;
  let map: YamlMap = new Map();
  if (assets instanceof Map) map = assets;
  const numbers = { seen: false };
  const values = [...READ.map((key) => preference(map, key)), map.get("harnesses") ?? undefined];
  return {
    view: values.map((value) => canonical(value, numbers)).join("\n"),
    numbers: numbers.seen,
  };
}

const text = (a: LandArgs, name: string): string => optStr(a, name) ?? "";

/** `validate_effect(core, live=live)` for the land-check run parsed as `a`, read once as `Change`
 * reads it: `raw` is the target, else the ref, and without one Python returns at once. */
export function effectGuard(a: LandArgs, assets: DecidedAssets): (live: PyObject | null) => void {
  const args = { ...a };
  const target = text(args, "target");
  const raw = target === "" ? text(args, "ref") : target;
  const head = text(args, "head");
  // Read once: a seam whose `decided` reads the file again must not move the decision.
  const decided = assets.decided;
  const view = landingView(decided);
  return (live) => {
    if (raw === "") return;
    // `request.supplied_head and live.get("head") != request.supplied_head`.
    if (head !== "" && live !== null && live.get("head") !== head)
      throw new PyValueError(IDENTITY_CHANGED);
    // `policy != state.effects["policy"]`, for the values land-check decided from.
    let again: string;
    try {
      again = assets.read(args);
    } catch {
      throw new PyValueError(IDENTITY_CHANGED);
    }
    if (again === decided) return;
    const now = landingView(again);
    if (view === undefined || now?.view !== view.view) throw new PyValueError(IDENTITY_CHANGED);
    // The engine reads `2` and `2.0`, `0.0` and `-0.0` alike, where Python's loader reads an int
    // and a float and `policy_revision` hashes them apart: a changed file holds on a number.
    if (now.numbers) throw new PyValueError(IDENTITY_CHANGED);
  };
}
