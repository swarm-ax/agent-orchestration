import { resolve } from "node:path";

import { utf8Io } from "../../host/text.ts";
import { checkoutRoot } from "../selection/io.ts";
import { deferNow } from "../selection/types.ts";
import { lexical, pathFlag, THREAD_ID_MAX, type Parsed } from "./args.ts";
import { requireRealHost } from "./refusals.ts";
import { absent, requireQuietHost, type BoardEnv } from "./sandbox.ts";
import { nonAscii, snapshotLimit, snapshotPolicy } from "./snapshot-options.ts";
import { checkBoardCaller } from "./state.ts";

export { printable } from "../../host/text.ts";
export { nonAscii } from "./snapshot-options.ts";
export type { BoardEnv } from "./sandbox.ts";

const provenPythonStartup = new Set(["PYTHONIOENCODING", "PYTHONUTF8", "PYTHONDONTWRITEBYTECODE"]);

/** With no assets, an explicit T3 snapshot reads only repository policy before its listing. */
function requireSnapshotPolicy(env: BoardEnv, parsed: Parsed): void {
  checkBoardCaller(env.env ?? process.env, parsed);
  const root = checkoutRoot(env.cwd, env.env);
  if (nonAscii(root)) deferNow("path form needs Python");
  if (snapshotPolicy(root).fields.has("Board"))
    deferNow("repository policy overrides Board options");
}

export function requireSnapshotEnvironment(vars: NodeJS.ProcessEnv): void {
  utf8Io(vars);
  // Encodings are checked above. The other admitted switch only suppresses bytecode writes.
  if (
    !["", "1"].includes(vars.PYTHONDONTWRITEBYTECODE ?? "") ||
    Object.entries(vars).some(
      ([name, value]) =>
        value !== undefined &&
        !provenPythonStartup.has(name) &&
        (name.startsWith("PYTHON") || name.startsWith("_PYTHON") || name === "__PYVENV_LAUNCHER__"),
    )
  )
    deferNow("Python startup diagnostics need Python");
}

export function requireSnapshotHost(env: BoardEnv, parsed: Parsed, t3: boolean): number {
  const repo = pathFlag(parsed, "--repo");
  // Python uses a CLI assets path verbatim before the environment/default choice.
  const assets = parsed.flags.get("--assets");
  if (repo !== undefined || typeof assets === "string") {
    checkBoardCaller(env.env ?? process.env, parsed);
    return snapshotLimit(
      { ...env, assetsPath: typeof assets === "string" ? assets : env.assetsPath },
      repo,
    );
  }

  if (t3 && (nonAscii(env.cwd) || nonAscii(env.assetsPath) || lexical.test(env.assetsPath)))
    deferNow("path form needs Python");
  if (!absent(resolve(env.cwd, env.assetsPath))) requireRealHost(env, parsed);
  else if (t3) requireSnapshotPolicy(env, parsed);
  else requireQuietHost(env);
  return THREAD_ID_MAX;
}

export function requireUnicodeStdout(env: NodeJS.ProcessEnv): void {
  const locale = [env.LC_ALL, env.LC_CTYPE, env.LANG].find(
    (value) => value !== undefined && value !== "",
  );
  if (
    env.PYTHONUTF8 === "0" ||
    (env.PYTHONUTF8 !== "1" && !["c.utf-8", "c.utf8"].includes(locale?.toLowerCase() ?? ""))
  )
    deferNow("non-ASCII output outside a UTF-8 locale");
}
