import { preference, pyRepr, type YamlMap } from "../../core/entry.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { shown } from "../../supervision/text.ts";
import { closestMatch } from "../ledger/log-refusals.ts";
import { orchCommand } from "../selection/policy-check.ts";
import { asMap } from "../selection/severity.ts";
import { deferNow } from "../selection/types.ts";
import { capped } from "./check-notes.ts";
import { oneOf } from "./check-prefs.ts";

const CAP = "off critical high";
const KEYS = (
  "advise_on_item_done advise_on_land bypass_severity cap_exempt_severity closed_dedup_days " +
  "default_lane gate_manual_clear_ratio gate_min_resolved max_groups_per_day min_gap_hours " +
  "reservation_hours upstream_auto upstream_new_cap_per_day"
).split(" ");

export const reportedRetroKey = (key: string, repair: string[]): boolean =>
  key === "cap_exempt_severity" || (repair.length > 0 && !KEYS.includes(key));

export function checkErrors(errors: readonly string[], full: boolean): string[] {
  const lines = errors.map((line) => "error: " + line);
  return full ? lines : capped(lines, false).map((line) => shown(line, 350));
}

function unknownRepair(key: string, scope: string, retro: YamlMap): string {
  const target = "cap_exempt_severity";
  const typo = pythonRegex(String.raw`^cap_exempt_[a-z]{1,20}\Z`).test(key);
  if (!typo || target.startsWith(key + "_") || closestMatch(key, [target], 0.75) === undefined)
    deferNow("retro key repair needs the full check");
  if (retro.has(target)) deferNow("conflicting retro keys need the full check");
  return `rename unknown key ${pyRepr(key)} to ${pyRepr(target)} under ${scope}`;
}

export function retroReport(
  assets: YamlMap,
  path: string,
  errors: string[],
  full: boolean,
): string[] {
  const scopes = new Map([["preferences", assets]]);
  for (const [name, overlay] of asMap(assets.get("harnesses")))
    scopes.set(`harnesses.${name}.preferences`, asMap(overlay));
  let repair = "";
  let issue = "";
  let typo = "";
  for (const [name, scope] of scopes) {
    const space = name + ".retro";
    const retro = preference(scope, "retro");
    if (retro === undefined || retro === null) continue;
    if (!(retro instanceof Map)) {
      if (repair === "") repair = `write ${space} as a map`;
      continue;
    }
    for (const key of retro.keys()) {
      if (KEYS.includes(key)) continue;
      if (typo !== "") deferNow("multiple retro key repairs need the full check");
      typo = unknownRepair(key, space, retro);
    }
    const cap = retro.get("cap_exempt_severity");
    if (repair === "" && cap !== undefined && !oneOf(CAP)(cap)) {
      const field = space + ".cap_exempt_severity";
      const allowed = CAP.split(" ").join(", ");
      repair = `set ${field} to one of ${allowed}`;
      issue = `error: ${field}: expected ${allowed}`;
    }
  }
  if (typo !== "") repair = typo;
  if (repair === "") return [];
  const lines = typo === "" ? (issue === "" ? [] : [issue]) : checkErrors(errors, full);
  const rerun = orchCommand("check", "--assets", path);
  const action = `action: ${repair} in ${path} and run ${rerun}`;
  if (typo !== "" && Array.from(action).length > 350) {
    const suffix = ` in ${shown(path, 80)} and rerun orch.py check with the same arguments`;
    return [...lines, `action: ${shown(repair, 342 - Array.from(suffix).length)}${suffix}`];
  }
  return [...lines, action];
}
