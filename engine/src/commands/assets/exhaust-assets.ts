import { badPairs, badPairsNote } from "../../commands-routing/inputs.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { deferNow } from "../shared/result.ts";
import { withSelection } from "./exhaust-model.ts";
import { COMPLEXITY, pairsOf } from "./exhaust-select.ts";
import { prepareAssetsLines } from "./provider-edit.ts";

export { capacityRedirect, redirect } from "./exhaust-select.ts";
export { shellQuote } from "../../commands-dispatch/pycompat.ts";
export { admitAssetsMapping, resolvePoolId } from "./admit.ts";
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

export type Parsed = { p: string; m: string; vals: Map<string, string> };
const VALUED =
  "--run-id --ledger --repo --assets --group --model --ref --now --catalog --schedule --coordination --complexity --risk --available --role --implementer --below-tier".split(
    " ",
  );
const SWITCHES = ["--self", "--ui", "--full"];
const BAD_EMPTY = ["--group", "--run-id", "--model"];
function readOption(
  flag: string,
  inline: string | undefined,
  following: string | undefined,
): string {
  if (SWITCHES.includes(flag) && inline === undefined) return "true";
  const value = inline ?? following;
  if (
    !VALUED.includes(flag) ||
    value === undefined ||
    (inline === undefined && value.startsWith("-"))
  )
    deferNow(`flag ${flag}`);
  if (flag === "--ref" && value.includes("://")) deferNow("--ref URL needs Python");
  if (value === "" && BAD_EMPTY.includes(flag)) deferNow(`flag ${flag}`);
  return value;
}

export function parseArgs(argv: readonly string[]): Parsed {
  if (argv.some((arg) => arg.includes("\ufffd"))) deferNow("exhaust argument is not UTF-8");
  const [vals, pos] = [new Map<string, string>(), [] as string[]];
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i] ?? "";
    if (!token.startsWith("-")) pos.push(token);
    else {
      const eq = token.indexOf("=");
      const flag = eq < 0 ? token : token.slice(0, eq);
      if (vals.has(flag) && !SWITCHES.includes(flag)) deferNow(`flag ${flag}`);
      const inline = eq < 0 ? undefined : token.slice(eq + 1);
      vals.set(flag, readOption(flag, inline, argv[i + 1]));
      if (inline === undefined && VALUED.includes(flag)) i += 1;
    }
  }
  const p = pos[0] ?? "";
  if (pos.length !== 2 || p === "" || p !== p.trim()) deferNow("exhaust args");
  return { p, m: pos[1] ?? "", vals };
}

const COORDINATION = pythonRegex("^[012]$");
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
    key === "--available" ? vals.has(key) : Boolean(vals.get(key)),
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
  for (const [flag, choices] of CHOICES)
    if (vals.has(flag) && !choices.includes(value(vals, flag))) deferNow(`invalid ${flag}`);
  const coord = vals.get("--coordination");
  if (coord !== undefined && !COORDINATION.test(coord)) deferNow("invalid --coordination");
  if (value(vals, "--available").trimStart().startsWith("@"))
    deferNow("--available @file needs Python");
  const pairs = pairsOf(vals);
  if (vals.has("--available") && pairs.length === 0) return missingOffers;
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
