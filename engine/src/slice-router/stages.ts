/**
 * The cutover stages (#618): `hybrid` answers only the forms of approved stages and leaves every
 * other command and form to Python. Only stage 1, the forms that write nothing, is approved; a
 * later stage adds its rows here when it is. `ts` does not read this table.
 */
type Accepts = (argv: readonly string[]) => boolean;

const every: Accepts = () => true;

/** argparse accepts a prefix of a long flag, so `--ch` is `--check` too. */
export const noCheck: Accepts = (argv) =>
  argv.every((arg) => !(arg.startsWith("--c") && "--check".startsWith(arg.split("=")[0] ?? "")));

const noLand: Accepts = (argv) =>
  argv.every((arg) => !(arg.startsWith("--la") && "--land".startsWith(arg.split("=")[0] ?? "")));

const STAGE_1: ReadonlyMap<string, Accepts> = new Map([
  ["classify", every],
  ["policy", noCheck],
  ["plan-check", every],
  ["operator-turn", (argv: readonly string[]) => argv[0] === "status"],
  ["check", every],
  ["item", every],
  ["log", every],
  ["dispatch-check", every],
  ["snapshot", every],
  ["select", every],
  ["scope", every],
  ["review-round", noLand],
]);

/**
 * The forms, by command, whose own answer `hybrid` may print: each has either 50 shadow
 * comparisons with 0 differences or a replay of all distinct real calls from a declared window
 * with 0 differences and 0 defer-after-write. Python answers every other form of an approved
 * stage, compared or not. A form is added only by a PR that cites its counts (from
 * `tooling/shadow-counts.ts` or the replay report, noting any real-call count below 50 under
 * accepted risk); nothing is added at run time.
 */
export const PROVEN: ReadonlySet<string> = new Set([
  "check",
  "item",
  "log",
  "dispatch-check",
  "snapshot",
  "select",
  "scope",
  "review-round",
]);

/** Is this command line (command first) a form of an approved stage? */
export function approved([command = "", ...argv]: readonly string[]): boolean {
  return STAGE_1.get(command)?.(argv) === true;
}
