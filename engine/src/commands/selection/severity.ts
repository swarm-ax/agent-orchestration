// `orch.py severity` (`severity_cmd` / `_severity_text` in orch_core.py), and the harness overlay
// of `effective_asset_view` for the preferences the selection commands read.
import { resolve } from "node:path";

import { preference, type YamlMap, type YamlValue } from "../../core/entry.ts";
import { strip } from "../../core/yaml.ts";
import { openThread } from "../../host/thread.ts";
import { readAssets } from "./io.ts";
import {
  deferNow,
  flagText,
  guarded,
  handled,
  readFlags,
  type SelectionEnv,
  type SelectionResult,
} from "./types.ts";

const SCALE: YamlMap = new Map<string, YamlValue>([
  [
    "P0",
    "Damage now or imminent: data loss, secret leak, production broken, a gate that routinely lands unreviewed code",
  ],
  ["P1", "A serious fault in everyday work or a clearly broken gate, no damage yet"],
  [
    "P2",
    "A real fault that can let something wrong through, or costs significant time, in specific conditions",
  ],
  ["P3", "A rare or low-impact case: a confusing message, a missing test"],
  ["P4", "Cosmetic or cleanup"],
]);

const asMap = (value: YamlValue | undefined): YamlMap =>
  value instanceof Map ? value : new Map<string, YamlValue>();

/** `_merge`: maps merge key by key, anything else replaces. */
function merge(base: YamlValue | undefined, over: YamlMap): YamlMap {
  const out = new Map(asMap(base));
  for (const [key, value] of over)
    out.set(key, value instanceof Map ? merge(out.get(key), value) : value);
  return out;
}

/** `HarnessAssets` raises on two pools whose ids differ only in case; its message is Python's. */
function uniquePools(assets: YamlMap): void {
  const pools = assets.get("providers");
  const ids = (Array.isArray(pools) ? pools : [])
    .map((pool) => asMap(pool).get("id"))
    .filter((id): id is string => typeof id === "string" && id !== "");
  if (ids.some((id) => Array.from(id).some((char) => char > "\x7f"))) deferNow("provider ids");
  if (new Set(ids.map((id) => id.toLowerCase())).size !== ids.length)
    deferNow("duplicate provider ids");
}

/** The raw overlay of the current harness, and assets with it merged (`effective_asset_view`). */
export function harnessView(raw: YamlMap, env: SelectionEnv): { overlay: YamlMap; view: YamlMap } {
  uniquePools(raw);
  const none = new Map<string, YamlValue>();
  if (!raw.has("harnesses")) return { overlay: none, view: raw };
  if (env.env === undefined) deferNow("harness preference overlays");
  const { harness } = openThread({ cwd: env.cwd, assetsPath: env.assetsPath, env: env.env });
  if (harness === undefined) return { overlay: none, view: raw };
  const overlay = asMap(asMap(asMap(raw.get("harnesses")).get(harness)).get("preferences"));
  if (overlay.size === 0) return { overlay, view: raw };
  const view = new Map(raw);
  view.set("preferences", merge(raw.get("preferences"), overlay));
  return { overlay, view };
}

/** `_valid_severity_scale`. */
function validScale(value: YamlValue | undefined): boolean {
  if (!(value instanceof Map) || value.size !== SCALE.size) return false;
  return [...SCALE.keys()].every((level) => {
    const text = value.get(level);
    if (
      typeof text !== "string" ||
      strip(text) === "" ||
      text.includes("\n") ||
      text.includes("\r")
    )
      return false;
    // Python cannot print a lone surrogate.
    if (!text.isWellFormed()) deferNow("severity text encoding");
    return true;
  });
}

export function runSeverity(argv: readonly string[], env: SelectionEnv): SelectionResult {
  return guarded(() => {
    const flags = readFlags(argv, ["--assets"], ["--full"]);
    const names = argv.filter((t) => t.startsWith("--")).map((t) => t.split("=", 1).join(""));
    if (new Set(names).size !== names.length) deferNow("repeated flag");
    if ([...flags.values()].includes("")) deferNow("empty value");
    const assets = readAssets(resolve(env.cwd, flagText(flags, "--assets", env.assetsPath)));
    const { overlay, view } = harnessView(assets, env);
    const scoped = overlay.get("severity_scale") ?? null;
    const value =
      scoped !== null && !validScale(scoped) ? scoped : preference(view, "severity_scale");
    const scale = validScale(value) ? (value as YamlMap) : SCALE;
    return handled(
      0,
      [...SCALE.keys()].map((level) => `${level}: ${scale.get(level) as string}`),
    );
  });
}
