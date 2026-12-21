// `preferences.tick.sources`: which observers decide supervision crossings.
//   llm   (default) an LLM-driven tick collects the snapshot; the local evaluator is not consulted.
//   local the deterministic evaluator decides; quiet ticks wake no LLM.
//   auto  local first with LLM fallback, the same as [local, llm].
// A list of `llm` and `local` is also accepted. Override it in assets.yaml under
// preferences.tick.sources; invalid values keep the default and return a repair note.
import { preference } from "../core/assets.ts";
import type { YamlMap, YamlValue } from "../core/yaml.ts";
import { own } from "./text.ts";

export type TickSource = "llm" | "local";

export const DEFAULT_TICK_SOURCES: readonly TickSource[] = ["llm"];

export interface TickSources {
  sources: readonly TickSource[];
  note?: string;
}

const NAMES: Readonly<Record<string, readonly TickSource[]>> = {
  llm: ["llm"],
  local: ["local"],
  auto: ["local", "llm"],
};

const REPAIR = "set preferences.tick.sources to llm, local, auto, or a list of llm and local";

export function parseTickSources(value: YamlValue | undefined): TickSources {
  if (value === undefined || value === null) return { sources: DEFAULT_TICK_SOURCES };
  const named = typeof value === "string" ? own(NAMES, value) : undefined;
  if (named !== undefined) return { sources: named };
  if (Array.isArray(value) && value.length > 0) {
    const sources = new Set<TickSource>();
    for (const entry of value) {
      if (entry !== "llm" && entry !== "local")
        return { sources: DEFAULT_TICK_SOURCES, note: REPAIR };
      sources.add(entry);
    }
    return { sources: [...sources] };
  }
  return { sources: DEFAULT_TICK_SOURCES, note: REPAIR };
}

export function tickSources(assets: YamlMap): TickSources {
  return parseTickSources(preference(assets, "tick.sources"));
}

/** The deterministic evaluator runs only when the sources include `local`. */
export function consultsLocal(sources: TickSources): boolean {
  return sources.sources.includes("local");
}
