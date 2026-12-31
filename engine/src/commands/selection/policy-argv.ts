// `orch.py policy`'s options, with the errors argparse prints for them.
import { parseArgparse, type ArgparseSpec } from "../shared/argv.ts";
import { finishedResult } from "../shared/result.ts";
import { deferNow, type SelectionResult } from "./types.ts";

export type Flags = Map<string, string | true>;

const PATHS = ["--assets", "--catalog", "--repo", "--repo-dir"];
const COUNTS = ["--context-tokens", "--context-window"];
// In the order argparse declares them.
const FLAGS = ["--full", ...PATHS, "--check", "--review-required", ...COUNTS, "--context-model"];
// Every key, in the order the other specs list them, so the native build gives them one layout.
const SPEC: ArgparseSpec = {
  command: "policy",
  usageTail: "",
  valued: {
    ...Object.fromEntries([...PATHS, ...COUNTS, "--context-model"].map((name) => [name, null])),
    "--review-required": ["yes", "no"],
  },
  switches: ["--full", "--check"],
  required: [],
  exclusive: [
    ["--check", "--review-required", "--context-tokens"],
    ["--context-window", "--context-model"],
  ],
  ints: COUNTS,
  floats: [],
  shortHelpClusters: false,
  variadic: [],
  aliases: { "--repo-dir": "--repo" },
  complete: true,
  options: ["-h", "--help", ...FLAGS],
  visible: ["--help", ...FLAGS],
  paths: PATHS,
  positionals: [],
  onChoiceError: () => undefined,
  deferCloseChoice: false,
  explicitHarness: undefined,
};

const long = (arg: string) => Array.from(arg).filter((c) => c >= "0" && c <= "9").length > 4300;

/**
 * The options, or argparse's error. Behind a leading `--harness`, a suggested choice is left to
 * Python, whose corrected example repeats those words.
 */
export function policyFlags(
  argv: readonly string[],
  explicit: string | undefined,
): Flags | SelectionResult {
  // This port writes no receipt for a key, and Python's `int` refuses more than 4300 digits.
  if (argv.some((arg) => arg.startsWith("--i") || long(arg))) deferNow("flag needs argparse");
  try {
    const { flags, help } = parseArgparse(
      { ...SPEC, deferCloseChoice: explicit !== undefined, explicitHarness: explicit },
      argv,
    );
    if (help) deferNow("policy help");
    return flags;
  } catch (error) {
    const result = finishedResult(error);
    if (result?.status !== "handled") throw error;
    const { exitCode, stdout, stderr } = result;
    return { kind: "handled", exitCode, stdout, stderr };
  }
}

/** `int(text)` of a value argparse accepted. */
export const pyInteger = (flags: Flags, name: string): bigint | undefined => {
  const text = String(flags.get(name) ?? "").replaceAll("_", "");
  return text === "" ? undefined : BigInt(text.trim().replace("+", ""));
};
