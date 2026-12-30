// Why the engine could not answer an argv, for callers that may not fall back to Python.
// `argv-inventory.json` mirrors `orch_cli.build_parser`; `argv-defer.process.test.ts` compares them.
import inventory from "./argv-inventory.json" with { type: "json" };
import { argparseRejects, buildSpec, type Spec } from "./bridge-argparse.ts";

/** `usage`: argparse rejects the line. `unported`: Python may accept it. */
export type ArgvDefer = "usage" | "unported";

const specs = new Map<string, Spec>(
  Object.entries(inventory).map(([command, { flags, req, mutex, min, max, alias, choices }]) => [
    command,
    buildSpec({ flags, req, mutex, min, max, alias, choices }),
  ]),
);

export function argvDefer(command: string, argv: readonly string[]): ArgvDefer {
  const spec = specs.get(command);
  // argparse treats `--` differently across versions.
  if (spec === undefined || argv.includes("--")) return "unported";
  return argparseRejects(spec, argv) ? "usage" : "unported";
}
