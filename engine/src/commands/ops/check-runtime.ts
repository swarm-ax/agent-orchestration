import { accessSync, constants, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";

import type { YamlMap, YamlValue } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { deferNow } from "../selection/types.ts";
import type { OpsContext } from "./result.ts";

// Python's `ENGINE_CLI_SOURCES`.
const SOURCES =
  "cli-routes.ts cli.ts contracts.ts dispatcher.ts encode-page.ts encoding.ts exit-status.ts " +
  "main.ts parity/regex.ts review-projection.ts reviews.ts";
const VERSION = pythonRegex(String.raw`^(\d+)\.\d+\.\d+\Z`);
const TS_NOTE =
  "note: Node source hooks can exceed the latency budget. Use AO_ENGINE=python only on the hook command";

/** `source_available`: a checkout whose pinned Node and engine sources are all in place. */
function sourceAvailable(engine: string): boolean {
  try {
    const node = `${engine}/node_modules/.bin/node`;
    const pkg = `${engine}/node_modules/node`;
    accessSync(node, constants.X_OK);
    const [shim, real] = [statSync(node), statSync(`${pkg}/bin/node`)];
    if (!shim.isFile() || shim.dev !== real.dev || shim.ino !== real.ino) return false;
    for (const name of SOURCES.split(" "))
      if (!statSync(`${engine}/src/${name}`).isFile()) return false;
    const meta = JSON.parse(readFileSync(`${pkg}/package.json`, "utf8")) as Record<string, unknown>;
    const pin = readFileSync(`${engine}/../.nvmrc`, "utf8").trim();
    const major = VERSION.exec(pin)?.[1];
    return meta.name === "node" && meta.version === pin && Number(major) >= 26;
  } catch {
    return false;
  }
}

/**
 * Python looks beside the `orch.py` it runs, which the launcher names in `AO_PYTHON_CLI`: an
 * installed skill or another checkout answers for its own engine, not for this one.
 */
function ownCli(env: OpsContext["env"], engine: string): boolean {
  const cli = env.AO_PYTHON_CLI ?? "";
  if (cli === "") return true;
  try {
    const own = `${engine}/../skills/agent-orchestration/scripts/orch.py`;
    return isAbsolute(cli) && realpathSync(cli) === realpathSync(own);
  } catch {
    return false;
  }
}

/**
 * `_check_runtime` for settings that draw no repair or conflict line: the notes it prints after the
 * verdict. The values themselves are already validated as preferences.
 */
export function runtimeNotes(
  preferences: YamlValue | undefined,
  env: OpsContext["env"],
  engine = fileURLToPath(new URL("../../../", import.meta.url)),
): string[] {
  const runtime = preferences instanceof Map ? preferences.get("runtime") : undefined;
  const own: YamlMap = runtime instanceof Map ? runtime : new Map();
  const [pin, native] = [own.get("engine"), own.get("native")];
  const override = env.AO_ENGINE ?? "";
  const nativeOverride = env.AO_NATIVE ?? "";
  if (!["", "python", "hybrid", "ts"].includes(override)) deferNow("AO_ENGINE needs a repair");
  if (!["", "0", "1"].includes(nativeOverride)) deferNow("AO_NATIVE needs a repair");
  if (pin !== undefined && override !== "" && pin !== override) deferNow("AO_ENGINE conflicts");
  if (native !== undefined && nativeOverride !== "" && native !== (nativeOverride === "1"))
    deferNow("AO_NATIVE conflicts");
  const requested = override || (typeof pin === "string" ? pin : "python");
  if (requested === "python") return [];
  if (!ownCli(env, engine) || !sourceAvailable(engine))
    deferNow("the engine sources need Python's note");
  return requested === "ts" ? [TS_NOTE] : [];
}
