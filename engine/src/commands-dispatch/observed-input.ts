// The text of an `--observed` value: a small file, or standard input for `-`.
import { JsonDecodeError } from "../commands/landing/forge/errors.ts";
import { type PyJson, pyJsonLoads } from "../commands/landing/forge/py-json.ts";
import { fromCwd, readBounded, textOf } from "../commands/ops/files.ts";
import { expandUser } from "../commands/shared/paths.ts";
import { readStdin } from "../stdin-handover.ts";
import { isAscii } from "./pycompat.ts";
import { deferNow, type DispatchEnv } from "./result.ts";

const LIMIT = 256 * 1024;

/** Python decodes standard input by the locale; every encoding it uses there agrees on ASCII. */
function stdinText(): string {
  const data = readStdin(LIMIT)?.toString("latin1");
  return data !== undefined && isAscii(data)
    ? data
    : deferNow("observed settings need Python: standard input");
}

/** `os.path.expanduser` of a named file; standard input and an empty value name none. */
export function observedFile(value: string | undefined, env: DispatchEnv): string | undefined {
  if (value === undefined || value === "" || value === "-") return undefined;
  const path = value.includes("\0") ? undefined : expandUser(value, env.env?.HOME);
  return path ?? deferNow("observed or resumed");
}

/** The text of a call's input file, or `undefined` for one Python cannot open or decode. */
function inputText(value: string, env: DispatchEnv): string | undefined {
  if (value === "-") return stdinText();
  const path = observedFile(value, env);
  if (path === undefined) return undefined;
  const read = readBounded(fromCwd(env.cwd, path), LIMIT);
  if (read === "error" || read === "directory") return undefined;
  if (read === "special" || read.length > LIMIT) return deferNow("observed or resumed");
  return textOf(read, LIMIT);
}

/** `json.load` of a call's input file, or `undefined` where Python raises. */
export function inputJson(file: string, env: DispatchEnv): { value: PyJson } | undefined {
  const data = inputText(file, env);
  if (data === undefined) return undefined;
  try {
    return { value: pyJsonLoads(data, false, true) };
  } catch (error) {
    if (error instanceof JsonDecodeError) return undefined;
    throw error;
  }
}
