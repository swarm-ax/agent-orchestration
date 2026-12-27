import { badPairs, badPairsNote } from "../../commands-routing/inputs.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { deferNow } from "../shared/result.ts";
import { admitAssetsMapping } from "./admit.ts";
import { withSelection } from "./exhaust-model.ts";
import { COMPLEXITY, pairsOf } from "./exhaust-select.ts";
import { detectHarness, scopedProviders } from "./followups-actions.ts";
import { prepareAssetsLines } from "./provider-edit.ts";

export { capacityRedirect, redirect } from "./exhaust-select.ts";
export { shellQuote } from "../../commands-dispatch/pycompat.ts";
export function exhaustReader(
  env: Readonly<Record<string, string | undefined>>,
): (lines: readonly string[]) => ReturnType<typeof admitAssetsMapping> {
  const harness = detectHarness(env);
  return (lines: readonly string[]) =>
    admitAssetsMapping(lines.join("\n"), (a) => scopedProviders(a, harness));
}
export { resolvePoolId } from "./admit.ts";
export { parseExhaustArgs, type ExhaustArgs } from "./exhaust-args.ts";

const FLOAT = pythonRegex(
  String.raw`^( +(?:- )?used_percent:[ \t]*)(-?[0-9]+\.0+)([ \t]*(?:#.*)?)\Z`,
);
const MARK = " # ao-exhaust-float:";
const QUOTED = pythonRegex(
  String.raw`^( +(?:- )?used_percent:[ \t]*)"-?[0-9]+\.0" # ao-exhaust-float:(-?[0-9]+\.0+)`,
);

// Quoting lets the editor admit probe percentages without dropping the Python float spelling.
export function prepareExhaustLines(content: string | undefined, now: string): string[] {
  const encoded = content
    ?.split("\n")
    .map((line) => {
      if (line.includes(MARK)) deferNow("reserved sample annotation in assets");
      return line.replace(FLOAT, (_, prefix: string, raw: string, tail: string) => {
        const value = Number(raw);
        if (!Number.isSafeInteger(value))
          deferNow("sample percentage is outside safe integer range");
        const integral = Object.is(value, -0) ? "-0" : String(value);
        return `${prefix}"${integral}.0"${MARK}${raw}${tail}`;
      });
    })
    .join("\n");
  return prepareAssetsLines(encoded, now);
}

export const restoreSamples = (lines: readonly string[]): string[] =>
  lines.map((line) => line.replace(QUOTED, "$1$2"));

const COORDINATION = pythonRegex("^[012]\\Z");
const NON_ASCII = pythonRegex("[^ -~]");
const value = (flags: Flags, key: string): string => flags.get(key) ?? "";
type Flags = ReadonlyMap<string, string>;
const WORKER = ["--complexity", "--risk", "--implementer", "--ui", "--below-tier"];
const CHOICES = new Map([
  ["--complexity", COMPLEXITY],
  ["--risk", ["low", "medium", "high"]],
  ["--role", ["implementer", "reviewer", "orchestrator"]],
  ["--below-tier", ["stage", "wait", "proceed"]],
]);

export function selectionFlags(vals: Flags): boolean {
  return [...WORKER, "--self", "--role", "--coordination", "--available"].some((key) =>
    key === "--available" ? pairsOf(vals).length > 0 : Boolean(vals.get(key)),
  );
}

const error = (why: string, next: string) => [`error: ${why}`, `action: ${next}`];
const missingOffers = error(
  "exhaust selection arguments require --complexity, --risk, and --available",
  "rerun exhaust with --complexity, --risk, and --available (or omit all selection flags to only record the lockout)",
);
function validateRole(vals: Flags, available: boolean): string[] | undefined {
  const coord = vals.has("--coordination");
  const self = vals.has("--self");
  const role = vals.get("--role");
  if (value(vals, "--schedule") !== "" && !self)
    return error(
      "--schedule only applies with --self (the orchestrator's own supervision schedule)",
      "rerun exhaust with --self --coordination 0|1|2 --available ... --schedule <id>, or omit --schedule",
    );
  if (!selectionFlags(vals)) return undefined;
  if (self || role === "orchestrator") {
    if (
      !coord ||
      !available ||
      WORKER.some((key) => Boolean(vals.get(key))) ||
      (self && role !== undefined)
    )
      deferNow("orchestrator selection flags need Python");
    return undefined;
  }
  if (
    coord ||
    (role === "reviewer" && !value(vals, "--implementer")) ||
    (role === "implementer" && value(vals, "--implementer") !== "")
  )
    deferNow("worker role arguments need Python");
  if (!value(vals, "--complexity") || !value(vals, "--risk") || !available) return missingOffers;
  return undefined;
}

export function validateSelection(vals: Flags): string[] | undefined {
  for (const [flag, choices] of Array.from(CHOICES))
    if (vals.has(flag) && !choices.includes(value(vals, flag))) deferNow(`invalid ${flag}`);
  const coord = vals.get("--coordination");
  if (coord !== undefined && !COORDINATION.test(coord)) deferNow("invalid --coordination");
  if (value(vals, "--available").trimStart().startsWith("@"))
    deferNow("--available @file needs Python");
  const pairs = pairsOf(vals);
  const invalid = validateRole(vals, pairs.length > 0);
  if (invalid !== undefined) return invalid;
  if (pairs.some((pair) => NON_ASCII.test(pair))) deferNow("available display text needs Python");
  const bad = withSelection(() => badPairs(pairs));
  if (bad.length === 0) return undefined;
  return error(
    "--available entries are not provider:model: " +
      (vals.has("--full") ? bad.join(", ") : badPairsNote(bad)),
    "fix --available (comma-separated <provider>:<model-id> pairs as discovery lists them) and rerun exhaust; nothing was recorded",
  );
}
