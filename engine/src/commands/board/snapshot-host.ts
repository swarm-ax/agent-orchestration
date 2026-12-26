import { lstatSync } from "node:fs";
import { join, resolve } from "node:path";

import { openPolicy } from "../../host/policy.ts";
import { utf8Io } from "../../host/text.ts";
import { checkoutRoot } from "../selection/io.ts";
import { deferNow } from "../selection/types.ts";
import { lexical, type Parsed } from "./args.ts";
import { requireRealHost } from "./refusals.ts";
import { absent, requireQuietHost, type BoardEnv } from "./sandbox.ts";
import { checkBoardCaller } from "./state.ts";

export type { BoardEnv } from "./sandbox.ts";

export const nonAscii = (text: string): boolean => Buffer.byteLength(text) !== text.length;

const provenPythonStartup = new Set(["PYTHONIOENCODING", "PYTHONUTF8", "PYTHONDONTWRITEBYTECODE"]);

/** With no assets, an explicit T3 snapshot reads only repository policy before its listing. */
function requireSnapshotPolicy(env: BoardEnv, parsed: Parsed): void {
  checkBoardCaller(env.env ?? process.env, parsed);
  const root = checkoutRoot(env.cwd, env.env);
  if (nonAscii(root)) deferNow("path form needs Python");
  for (const file of [".agents/orchestration.md", "AGENTS.md"]) {
    const path = join(root, file);
    if (!absent(path) && (lstatSync(path).mode & 0o444) === 0)
      deferNow("repo policy present or unreadable");
  }
  if (openPolicy(root).fields.has("Board")) deferNow("repository policy overrides Board options");
}

function requireSnapshotEnvironment(vars: NodeJS.ProcessEnv): void {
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

export function requireSnapshotHost(env: BoardEnv, parsed: Parsed, t3: boolean): void {
  if (t3) {
    requireSnapshotEnvironment(env.env ?? process.env);
    if (nonAscii(env.cwd) || nonAscii(env.assetsPath) || lexical.test(env.assetsPath))
      deferNow("path form needs Python");
  }
  if (!absent(resolve(env.cwd, env.assetsPath))) requireRealHost(env, parsed);
  else if (t3) requireSnapshotPolicy(env, parsed);
  else requireQuietHost(env);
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
