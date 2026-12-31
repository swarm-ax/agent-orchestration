// The fields `orch.py policy` reads whole, diagnostics included (`_parse_typed_policy`). The other
// readers of `policy-fields.ts` keep deferring on a value Python reports.
import { pyPrintable } from "../../host/text.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { resetZone } from "../assets/reset-zone.ts";
import { DupKeyError, JsonDecodeError } from "../landing/forge/errors.ts";
import { isDict, pyJsonLoads } from "../landing/forge/py-json.ts";
import { parseJson } from "./io.ts";
import {
  invalidField,
  MAPS,
  parseField,
  splitItems,
  type Check,
  type Field,
} from "./policy-fields.ts";
import { retroLandCommand } from "./policy-options.ts";
import { globCompiles, pathIssue, singleGlob, space } from "./policy-risk.ts";

type Values = Record<string, unknown>;
type Drop = (field: string, values: Values) => Values;

const LANES: readonly unknown[] = ["direct", "reviewed-pr", "owner-decision"];
const BLOCKING = ["regression-vs-base", "security", "data-loss"];
const NONBLOCKING = ["follow-up", "accepted-risk"];
const skip = pythonRegex(String.raw`^[A-Za-z0-9._:/-]+\s*->\s*([^\\]*)\Z`);

const timezone: Check = (value) => value === "local" || resetZone(value) !== undefined;
const distinct =
  (known: readonly string[]): Check =>
  (value) =>
    Array.isArray(value) &&
    value.every((item) => typeof item === "string" && known.includes(item)) &&
    new Set(value).size === value.length;
/** `_auto_activating_exclusions`. */
const exclusions: Check = (value) =>
  Array.isArray(value) &&
  value.every(
    (glob) =>
      typeof glob === "string" &&
      !glob.startsWith("./") &&
      !glob.includes("\\") &&
      pyPrintable(glob) &&
      pathIssue(glob) === undefined &&
      singleGlob(glob) &&
      globCompiles(glob),
  );
const OPTIONS: Readonly<Record<string, Readonly<Record<string, Check>>>> = {
  Ledger: { daily_timezone: timezone },
  Board: { nudge_timezone: timezone },
  "Review-options": {
    after_cap_blocking: distinct(BLOCKING),
    after_cap_nonblocking: (value) =>
      distinct(NONBLOCKING)(value) && (value as unknown[]).includes("follow-up"),
    auto_activating_exclude: exclusions,
    hygiene_paths: exclusions,
  },
};

/** `parse_retro_policy` for `Retro lanes`. */
function retroLanes(raw: string): boolean {
  const rules = uniqueObject(raw);
  return (
    rules !== undefined &&
    Array.from(rules.keys()).every(
      (glob) =>
        LANES.includes(rules.get(glob)) &&
        (glob === "default" ||
          (glob !== "" &&
            !glob.includes("\\") &&
            pyPrintable(glob) &&
            singleGlob(glob) &&
            globCompiles(glob.startsWith("./") ? glob.slice(2) : glob))),
    )
  );
}

/** A JSON object without repeated keys. */
function uniqueObject(raw: string) {
  try {
    const value = pyJsonLoads(raw, true, true);
    return isDict(value) ? value : undefined;
  } catch (error) {
    if (error instanceof JsonDecodeError || error instanceof DupKeyError) return undefined;
    throw error;
  }
}

function reviewSkip(raw: string): boolean {
  const globs = splitItems(raw).map((item) => skip.exec(item)?.[1]);
  return globs.length > 0 && globs.every((glob) => glob !== undefined && singleGlob(glob));
}

const GRAMMARS: Readonly<Record<string, (raw: string) => boolean>> = {
  "Retro lanes": retroLanes,
  "Retro land": retroLandCommand,
  "Review-skip": reviewSkip,
  Prod: (raw) => splitItems(raw).length > 0 && !splitItems(raw).some((item) => space.test(item)),
};

function mapErrors(key: string, invalid: readonly string[]): Field {
  if (key === "Retro" && invalid.includes("cap_exempt_severity"))
    return {
      errors: ["Retro.cap_exempt_severity: expected off, critical, or high"],
      invalidOption: "Retro.cap_exempt_severity",
    };
  const wrong = (option: string) => key === "Review-options" && invalid.includes(option);
  const exclude =
    "set Review-options.auto_activating_exclude to an array of normalized repo-relative globs";
  const last = wrong("post_cap_fix_review")
    ? 'set Review-options.post_cap_fix_review to "never" or "once"'
    : invalidField(key);
  return { errors: wrong("auto_activating_exclude") ? [exclude, last] : [last] };
}

/** One field as `policy` parses it; `drop` removes the options Python does not know. */
export function typedField(key: string, value: string, dir: string, drop: Drop): Field {
  const grammar = GRAMMARS[key];
  if (grammar !== undefined) return { errors: grammar(value) ? [] : [invalidField(key)] };
  const known = MAPS.get(key);
  if (known === undefined) return parseField(key, value, dir);
  const parsed =
    key === "Retro" && uniqueObject(value) === undefined ? undefined : parseJson(value);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    return mapErrors(key, []);
  const spec = { ...known, ...OPTIONS[key] };
  const values = drop(key, parsed as Values);
  const invalid = Object.keys(values).filter((name) => spec[name]?.(values[name]) !== true);
  return invalid.length > 0 ? mapErrors(key, invalid) : { errors: [], values };
}
