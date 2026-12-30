// What the CLI answers before any handler, lock or Python process runs.
import process from "node:process";

import { pythonOutputIsUtf8 } from "../../host/text.ts";
import { flatRefRefusal } from "./flat-ref.ts";
import { standaloneHelpText } from "./standalone-help.ts";

/** The exit code of a call answered here, its output written, or undefined. */
export function earlyAnswer(argv: readonly string[]): number | undefined {
  const refusal = flatRefRefusal(argv);
  if (refusal !== undefined) {
    process.stderr.write(refusal);
    return 2;
  }
  const help = standaloneHelpText(argv);
  if (help === undefined || !pythonOutputIsUtf8(process.env)) return undefined;
  process.stdout.write(help);
  return 0;
}
