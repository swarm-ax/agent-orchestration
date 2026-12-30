import { badPairs, badPairsNote } from "../../commands-routing/inputs.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { deferNow } from "../shared/result.ts";
import { admitAssetsMapping } from "./admit.ts";
import { applyHarnessOverlay, normalizeEmptyProviders } from "./exhaust-layout.ts";
import { withSelection } from "./exhaust-model.ts";
import { COMPLEXITY, pairsOf } from "./exhaust-select.ts";
import { detectHarness, scopedProviders } from "./followups-actions.ts";
import { prepareAssetsLines } from "./provider-edit.ts";

export { expandAvailable } from "./exhaust-offers.ts";
export { capacityRedirect, redirect } from "./exhaust-select.ts";
export { shellQuote } from "../../commands-dispatch/pycompat.ts";
export { admitExhaustPre, editExhaustLines, overlayGuardKey } from "./exhaust-layout.ts";
export const exhaustHarness = (
  env: Readonly<Record<string, string | undefined>>,
  capabilities: boolean,
): string | undefined => detectHarness(env) ?? (capabilities ? "t3" : undefined);
export function exhaustReader(
  env: Readonly<Record<string, string | undefined>>,
  capabilities: boolean,
): (lines: readonly string[]) => ReturnType<typeof admitAssetsMapping> {
  const harness = exhaustHarness(env, capabilities);
  return (lines: readonly string[]) =>
    admitAssetsMapping(
      lines.join("\n"),
      (a) => scopedProviders(applyHarnessOverlay(a, harness), harness),
      { allowHarnesses: true },
    );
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
  const normalized = normalizeEmptyProviders(content);
  const encoded = normalized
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
const refusal = (why: string, next: string) => error(why, `rerun exhaust ${next}`);
const COORDINATED = "with --coordination 0|1|2 and --available";

// `_validate_exhaust`: the orchestrator ladder, for `--self` or `--role orchestrator`.
function validateLadder(vals: Flags, available: boolean): string[] | undefined {
  const self = vals.has("--self");
  const name = self ? "--self" : "--role orchestrator";
  const worker = [...WORKER, ...(self ? ["--role"] : [])];
  if (worker.some((key) => Boolean(vals.get(key))))
    return refusal(
      self
        ? "exhaust --self uses the orchestrator ladder (--coordination 0|1|2); omit worker flags"
        : "exhaust --role orchestrator does not accept worker flags",
      `${name} ${COORDINATED}`,
    );
  if (!vals.has("--coordination") || !available)
    return refusal(
      `exhaust ${name} requires --coordination 0|1|2 and --available`,
      `${name} ${COORDINATED}`,
    );
  return undefined;
}

function validateWorker(vals: Flags, available: boolean): string[] | undefined {
  const role = vals.get("--role");
  const impl = value(vals, "--implementer");
  if (vals.has("--coordination"))
    return refusal(
      "--coordination only applies with --self or --role orchestrator",
      "with --self --coordination 0|1|2 (or omit --coordination)",
    );
  if (!value(vals, "--complexity") || !value(vals, "--risk") || !available) return missingOffers;
  if (role === "reviewer" && !impl)
    return refusal(
      "exhaust --role reviewer requires --implementer <model-id>",
      "--role reviewer with --implementer <model-id>",
    );
  if (role === "implementer" && impl)
    return refusal(
      "--implementer only applies with --role reviewer",
      "with --role reviewer --implementer <model-id> (or omit --implementer)",
    );
  return undefined;
}

function validateRole(vals: Flags, available: boolean): string[] | undefined {
  if (value(vals, "--schedule") !== "" && !vals.has("--self"))
    return error(
      "--schedule only applies with --self (the orchestrator's own supervision schedule)",
      "rerun exhaust with --self --coordination 0|1|2 --available ... --schedule <id>, or omit --schedule",
    );
  if (!selectionFlags(vals)) return undefined;
  const ladder = vals.has("--self") || vals.get("--role") === "orchestrator";
  return ladder ? validateLadder(vals, available) : validateWorker(vals, available);
}

export function validateSelection(vals: Flags): string[] | undefined {
  for (const [flag, choices] of Array.from(CHOICES))
    if (vals.has(flag) && !choices.includes(value(vals, flag))) deferNow(`invalid ${flag}`);
  const coord = vals.get("--coordination");
  if (coord !== undefined && !COORDINATION.test(coord)) deferNow("invalid --coordination");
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
