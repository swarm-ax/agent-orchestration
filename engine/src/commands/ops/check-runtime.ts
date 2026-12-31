import { parseAssets, preference } from "../../core/assets.ts";
import type { YamlMap, YamlValue } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { accessSync, constants, readRegularFile, statSync } from "../../regular-file.ts";
import { engineDir } from "../../rpc-wire.ts";
import { DEFAULT_ENGINE, pythonRefusal, type RuntimeOptions } from "../../slice-router/router.ts";
import { deferNow } from "../selection/types.ts";
import { plainMapping } from "./check-yaml.ts";
import { readIfPresent } from "./files.ts";
import { finish, type OpsContext } from "./result.ts";

export type { RuntimeOptions } from "../../slice-router/router.ts";

export function alternateCheckAssets(path: string, max: number, options: RuntimeOptions): YamlMap {
  const text = readIfPresent(path, max);
  if (text === undefined) return deferNow("catalog and assets checks need Python");
  let assets: YamlMap;
  try {
    assets = plainMapping(text);
  } catch (error) {
    const loaded = parseAssets(text, path);
    // The permissive reader is only used to resolve a pin when the check gate refuses the file.
    if (!loaded.ok || preference(loaded.assets, "runtime.engine") !== "python") throw error;
    assets = loaded.assets;
  }
  if (preference(assets, "runtime.engine") === "python")
    finish(1, [], `error: ${pythonRefusal(options)}\n`);
  return assets;
}

// Python's `ENGINE_CLI_SOURCES`.
const SOURCES =
  "cli-routes.ts cli.ts contracts.ts dispatcher.ts encode-page.ts encoding.ts exit-status.ts " +
  "main.ts parity/regex.ts review-projection.ts reviews.ts rpc-wire.ts";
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
    const meta = JSON.parse(readRegularFile(`${pkg}/package.json`, "utf8")) as Record<
      string,
      unknown
    >;
    const pin = readRegularFile(`${engine}/../.nvmrc`, "utf8").trim();
    const major = VERSION.exec(pin)?.[1];
    return meta.name === "node" && meta.version === pin && Number(major) >= 26;
  } catch {
    return false;
  }
}

/** A launcher run has no engine source to prepare, so it draws neither runtime note. */
const noteless = (requested: string, env: OpsContext["env"]): boolean =>
  requested === "python" || (env.AO_PYTHON_CLI ?? "") !== "";

function runtimeProblem(
  pin: YamlValue | undefined,
  native: YamlValue | undefined,
  env: OpsContext["env"],
) {
  const override = env.AO_ENGINE ?? "";
  const nativeOverride = env.AO_NATIVE ?? "";
  if (!["", "python", "hybrid", "ts"].includes(override)) return "AO_ENGINE needs a repair";
  if (!["", "0", "1"].includes(nativeOverride)) return "AO_NATIVE needs a repair";
  if (pin !== undefined && override !== "" && pin !== override) return "AO_ENGINE conflicts";
  if (native !== undefined && nativeOverride !== "" && native !== (nativeOverride === "1"))
    return "AO_NATIVE conflicts";
  return undefined;
}

function daemonNotes(preferences: YamlValue | undefined, requested: string): string[] {
  const daemon = preferences instanceof Map ? preferences.get("daemon") : undefined;
  return daemon instanceof Map && daemon.has("group_commit_ms") && requested !== "python"
    ? [
        "note: the TypeScript daemon syncs each durable mutation separately; remove preferences.daemon.group_commit_ms",
      ]
    : [];
}

/**
 * `_check_runtime` for settings that draw no repair or conflict line: the notes it prints after the
 * verdict. The values themselves are already validated as preferences.
 */
export function runtimeNotes(
  preferences: YamlValue | undefined,
  env: OpsContext["env"],
  engine = engineDir(),
  options: RuntimeOptions = {},
): string[] {
  const runtime = preferences instanceof Map ? preferences.get("runtime") : undefined;
  const own: YamlMap = runtime instanceof Map ? runtime : new Map();
  const [pin, native] = [own.get("engine"), own.get("native")];
  const { defaultEngine = DEFAULT_ENGINE, allowPython = true } = options;
  const override = env.AO_ENGINE ?? "";
  const requested = override || (typeof pin === "string" ? pin : defaultEngine);
  const refuse = (reason: string): never =>
    allowPython ? deferNow(reason) : finish(1, [], `error: ${reason}\n`);
  if (!allowPython && (pin === "python" || requested === "python")) refuse(pythonRefusal(options));
  const problem = runtimeProblem(pin, native, env);
  if (problem !== undefined) refuse(problem);
  const notes = daemonNotes(preferences, requested);
  if (!allowPython || noteless(requested, env)) return notes;
  if (!sourceAvailable(engine)) deferNow("the engine sources need Python's note");
  return requested === "ts" ? [TS_NOTE, ...notes] : notes;
}
