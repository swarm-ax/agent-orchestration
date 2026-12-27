// #617 twin replay T2: the engine side of one call, run as a script inside the engine's box. It goes
// through the CLI's own routing (`runNodePorted`) with the box's environment, folder and assets, and
// prints whether the engine deferred, with its exit code and output. A follow hook (`review-round`)
// is left out, since it runs Python: that call is Python's, like any other the engine defers.
import process from "node:process";
import { fileURLToPath } from "node:url";

import { standaloneHelpText } from "../../../src/commands/shared/standalone-help.ts";
import { runNodePorted } from "../../../src/slice-router/wire-node.ts";

/** This script's path, for the replay to run in the box. */
export const ENGINE_CALL = fileURLToPath(import.meta.url);

if (import.meta.main) {
  const argv = JSON.parse(process.argv[2] ?? "[]") as string[];
  const help = standaloneHelpText(argv);
  let stdout = help ?? "";
  let stderr = "";
  const exit =
    help !== undefined
      ? 0
      : await runNodePorted(argv, {
          stdout: (text) => {
            stdout += text;
          },
          stderr: (text) => {
            stderr += text;
          },
          follow: new Map(),
        });
  process.stdout.write(
    JSON.stringify({ deferred: exit === undefined, exit: exit ?? null, stdout, stderr }),
  );
}
