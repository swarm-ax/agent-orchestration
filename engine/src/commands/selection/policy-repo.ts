import { pyRepr } from "../../core/entry.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { statSync } from "../../regular-file.ts";
import { shellQuote } from "../../supervision/text.ts";
import { usageError } from "../shared/argv.ts";
import { expandUser, pyJoin, pyNormpath } from "../shared/paths.ts";
import { checkoutRoot, skillFile } from "./io.ts";
import {
  deferNow,
  handled,
  modelledText,
  type SelectionEnv,
  type SelectionResult,
} from "./types.ts";

const selector = pythonRegex(String.raw`^--(?:rep(?:o(?:-(?:d(?:i(?:r)?)?)?)?)?)(?:=|\Z)`);

function correction(
  argv: readonly string[],
  given: string,
  env: SelectionEnv,
  explicit: string | undefined,
): SelectionResult {
  // The leading --harness can be glued or split. The router carries its value only.
  if (explicit !== undefined) deferNow("--repo is not a directory");
  const at = argv.findLastIndex((arg) => selector.test(arg));
  if (at < 0) deferNow("--repo is not a directory");
  const width = argv[at]?.includes("=") === true ? 1 : 2;
  const words = [
    "python3",
    skillFile("scripts/orch.py", env.env),
    "policy",
    ...argv.slice(0, at),
    "--repo-dir",
    "<checkout>",
    ...argv.slice(at + width),
  ];
  const message = `${pyRepr(given)} is not a directory; replace <checkout> with an existing directory`;
  return handled(
    2,
    [],
    usageError("policy", "", `${message}\ncorrected example: ${words.map(shellQuote).join(" ")}`),
  );
}

function directory(path: string): boolean {
  try {
    return statSync(path, { throwIfNoEntry: false })?.isDirectory() === true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOTDIR" || code === "ELOOP") return false;
    return deferNow("--repo spelling needs Python");
  }
}

/** Python validates the literal checkout before using its lexical absolute path. */
export function policyRepo(
  given: string,
  argv: readonly string[],
  env: SelectionEnv,
  explicit: string | undefined,
): string | SelectionResult {
  const vars = env.env ?? process.env;
  if (given === "") return checkoutRoot(env.cwd, vars);
  const expanded = expandUser(given, vars.HOME) ?? deferNow("--repo spelling needs Python");
  modelledText(expanded);
  const literal = pyJoin(env.cwd, expanded);
  const normalized = pyNormpath(literal);
  if (directory(literal) && directory(normalized)) return normalized;
  // Python tries to recover missing components canceled by .. and consults existing links.
  if (expanded.split("/").includes("..")) deferNow("--repo spelling needs Python");
  return correction(argv, given, env, explicit);
}
