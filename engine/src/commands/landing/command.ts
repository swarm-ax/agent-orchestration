// The land-check invocation as Python's argparse namespace, and the retry commands rendered from it.
import { shellQuote } from "../../commands-dispatch/pycompat.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { cleanRef } from "../../projection/clean-ref.ts";
import { truthy } from "../review/projection.ts";
import { safeRef } from "../shared/flat-ref.ts";

export { withoutPython } from "../shared/standalone.ts";

/** Namespace attributes by Python name (`repo_name`, `_repo_spelling`); `_opt_str` ignores non-strings. */
export type LandArgs = Readonly<Record<string, unknown>>;

export const optStr = (a: LandArgs, name: string): string | undefined =>
  typeof a[name] === "string" ? a[name] : undefined;

/** Python truthiness of an attribute (`a.receipt or ...`). */
export const given = (a: LandArgs, name: string): boolean => truthy(a[name]);

/** `_opt_str(a, name)` is a nonempty string. */
export const named = (a: LandArgs, name: string): boolean => (optStr(a, name) ?? "") !== "";

/** `_one_call`: `--operation merge` without a receipt flag. */
export const oneCall = (a: LandArgs): boolean =>
  a["operation"] === "merge" && !given(a, "receipt") && !given(a, "write_receipt");

const FORGE = [
  "adapter",
  "forge_state",
  "target",
  "operation",
  "receipt",
  "write_receipt",
  "merge_method",
];

/** `_uses_landing_forge`. */
export const usesLandingForge = (a: LandArgs): boolean => FORGE.some((name) => named(a, name));

/** `_command_ref`: the forge URL `--ref` named where `value` is its ledger key (#1591), else `value`. */
export function commandRef(a: LandArgs, value: string): string {
  const original = optStr(a, "ref");
  return original?.includes("://") === true && value === cleanRef(original) ? original : value;
}

/** Puts back the forge URL `--ref` named where an argument after `--ref` is its ledger key. */
function restoreRef(a: LandArgs, values: string[]): void {
  for (let index = 1; index < values.length; index++)
    if (values[index - 1] === "--ref")
      values[index] = safeRef(commandRef(a, values[index] ?? ""), [a["repo"], a["repo_dir"]]);
}

/** `_orch_command`. */
export function orchCommand(
  a: LandArgs,
  command: string,
  args: readonly string[],
  preserve: readonly string[],
): string {
  const values = [...args];
  let names = preserve;
  if (
    command === "followups" &&
    !names.includes("ledger") &&
    values.some((value) => value === "--done" || value.startsWith("--done="))
  )
    names = [...names, "ledger"];
  for (const name of names) {
    const value =
      name === "repo" ? (optStr(a, "_repo_spelling") ?? optStr(a, name)) : optStr(a, name);
    if (value !== undefined) values.push("--" + name.replaceAll("_", "-"), value);
  }
  restoreRef(a, values);
  const harness = optStr(a, "current_harness");
  const selected = harness === undefined || harness === "" ? [] : ["--harness", harness];
  const argv = ["orch.py", ...selected, command, ...values];
  return argv.map(shellQuote).join(" ");
}

const LAND_OPTIONS = (
  "ref risk repo repo_name base head available ledger assets catalog now adapter forge_state target " +
  "write_receipt merge_method attestation operation receipt plan_ref"
).split(" ");

/** `_land_check_command(a, *args, omit=omit)`. */
export const landCheckCommand = (
  a: LandArgs,
  args: readonly string[] = [],
  omit: readonly string[] = [],
): string =>
  orchCommand(
    a,
    "land-check",
    args,
    LAND_OPTIONS.filter(
      (name) => !omit.includes(name) && (name !== "plan_ref" || !omit.includes("adapter")),
    ),
  );

const SUSPICIOUS = pythonRegex(
  String.raw`[/\\]|^\.|^t3-[a-f0-9]{6,}\Z|^wt(?:-|\Z)|-[a-f0-9]{8,}\Z`,
  "i",
);
const TRAIL_SEP = pythonRegex(String.raw`[/\\]+\Z`);
const ANY_SEP = pythonRegex(String.raw`[/\\]`);
export function suspiciousRepo(raw: string): boolean {
  const key = raw.trim().replace(TRAIL_SEP, "").split(ANY_SEP).at(-1);
  return key === undefined || key === "" || key === "unknown" || SUSPICIOUS.test(key);
}
