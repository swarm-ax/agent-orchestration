// `select`'s `--now`, `--ledger` and `--paths`: read by the shared reader, apart from the flags
// whose choices and errors `argv.ts` models.
import { flagStamp } from "../commands/ledger/clock.ts";
import { parseArgsWith, type ArgsSpec } from "../commands/shared/argv.ts";
import { strip } from "../core/yaml.ts";
import { pythonRegex } from "../parity/regex.ts";
import { text, type Spec } from "./argv.ts";
import { stampNow } from "./defer-gate-digest.ts";
import { deferNow, type RoutingClock } from "./types.ts";

const OWN: ArgsSpec = {
  command: "select",
  valued: { "--now": null, "--ledger": null, "--paths": null },
  switches: [],
  required: [],
  lastWins: ["--now", "--ledger"],
  repeat: ["--paths"],
};

/** Any non-blank path without NUL; argparse accepts it and `taskShape` never persists it. */
const plainPath = (path: string): boolean => strip(path) !== "" && !path.includes("\0");

const PARENT = pythonRegex(String.raw`(?:^|/)\.\./`);

/** A ledger path that `expanduser` leaves alone and that names one file for Python and Node. */
const plainLedger = (path: string): boolean =>
  !path.startsWith("~") &&
  !["", ".", ".."].includes(path.split("/").at(-1) ?? "") &&
  !PARENT.test(path);

const RULES = {
  token: () => {},
  value: (value: string, name: string): boolean =>
    name === "--paths" ? plainPath(value) : name !== "--ledger" || plainLedger(value),
};

export type SelectArgs = {
  /** The tokens of every other flag, up to the first of ours without its value. */
  rest: string[];
  clock: RoutingClock | undefined;
  ledger: string | undefined;
  paths: string[];
  /** argparse's error for the flag of ours without a value, due once `rest` has parsed. */
  missing: string | undefined;
};

type Missing = { name: string; next: string | undefined };

function clockOf(given: string): RoutingClock {
  const stamp = flagStamp(given);
  const { ms, offsetMinutes } = stampNow(stamp);
  return { ms, offsetMinutes, stamp };
}

/**
 * Splits `args` as argparse would: one value for `--now` and `--ledger`, every following value for
 * `--paths` (`nargs="+"`). The token after another flag stays with it, so a misplaced one defers.
 */
export function splitSelectArgs(args: readonly string[], spec: Spec): SelectArgs {
  const rest: string[] = [];
  const own: string[] = [];
  let missing: Missing | undefined;
  for (let at = 0; at < args.length && missing === undefined; at++) {
    const token = args[at] ?? "";
    if (token === "--") {
      rest.push(...args.slice(at));
      break;
    }
    const name = token.split("=", 1)[0] ?? "";
    const attached = token.includes("=");
    if (!Object.hasOwn(OWN.valued, name)) {
      rest.push(token);
      const next = args[at + 1];
      if (attached || spec.switches.includes(name) || next === undefined) continue;
      rest.push(next);
      at++;
      continue;
    }
    if (attached) {
      own.push(token);
      continue;
    }
    const first = at + 1;
    const end = name === "--paths" ? args.length : Math.min(first + 1, args.length);
    while (at + 1 < end && !(args[at + 1] ?? "").startsWith("-")) own.push(`${name}=${args[++at]}`);
    if (at + 1 === first) missing = { name, next: args[first] };
  }
  const { flags, repeated } = parseArgsWith(RULES, OWN, own);
  return {
    rest,
    clock: flags.has("--now") ? clockOf(text(flags, "--now")) : undefined,
    ledger: flags.has("--ledger") ? text(flags, "--ledger") : undefined,
    paths: [...(repeated.get("--paths") ?? [])],
    missing: missing === undefined ? undefined : missingValue(args, spec, missing),
  };
}

/** argparse's message for a flag of ours that ends the call or stands before another option. */
function missingValue(args: readonly string[], spec: Spec, { name, next }: Missing): string {
  const flag = next?.split("=", 1)[0];
  // Parsing the remaining positionals first could mask this missing value.
  if (flag === "--catalog" || flag === "--plans-dir") deferNow("flag value needs argparse");
  const known =
    flag === undefined ||
    Object.hasOwn(spec.valued, flag) ||
    Object.hasOwn(OWN.valued, flag) ||
    spec.switches.includes(flag);
  // A URL anywhere in the call can draw an advisory first.
  if (!known || args.some((token) => token.includes("://"))) deferNow("flag value needs argparse");
  return `argument ${name}: expected ${name === "--paths" ? "at least one argument" : "one argument"}`;
}
