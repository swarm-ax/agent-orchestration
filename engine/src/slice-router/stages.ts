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

const STAGE_1: ReadonlyMap<string, Accepts> = new Map([
  ["classify", every],
  ["policy", noCheck],
  ["plan-check", every],
  ["operator-turn", (argv: readonly string[]) => argv[0] === "status"],
]);

/** Is this command line (command first) a form of an approved stage? */
export function approved([command = "", ...argv]: readonly string[]): boolean {
  return STAGE_1.get(command)?.(argv) === true;
}
