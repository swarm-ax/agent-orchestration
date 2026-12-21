/**
 * TypeScript port of `orch_slice_resolver.resolve_slices`. Same precedence,
 * same decision and warning shapes, so both engines agree on any input the
 * Python dry run accepts.
 */

export type SliceRuntime = "native" | "node";

export interface SliceDecision {
  runtime: SliceRuntime;
  reason: string;
}

export interface SliceResolution {
  decisions: Record<string, SliceDecision>;
  warnings: string[];
}

const isSliceRuntime = (value: unknown): value is SliceRuntime =>
  value === "native" || value === "node";

export function isMap(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const ESCAPES: Readonly<Record<string, string>> = { "\n": "\\n", "\r": "\\r", "\t": "\\t" };

/** Python `repr` of a string, for warning text that matches the Python engine. */
export function pyRepr(text: string): string {
  const quote = text.includes("'") && !text.includes('"') ? '"' : "'";
  let body = "";
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (char === "\\" || char === quote) body += "\\" + char;
    else if (ESCAPES[char] !== undefined) body += ESCAPES[char];
    else if (code < 0x20 || code === 0x7f) body += "\\x" + code.toString(16).padStart(2, "0");
    else body += char;
  }
  return quote + body + quote;
}

export function overrideWarning(key: string): string {
  return `remove preferences.runtime.slice_overrides[${pyRepr(key)}] (invalid entry)`;
}

export const MAP_WARNING = "remove preferences.runtime.slice_overrides (expected a map)";

function validOverrides(
  overrides: unknown,
  known: ReadonlySet<string>,
  warnings: string[],
): Map<string, SliceRuntime> {
  const valid = new Map<string, SliceRuntime>();
  if (overrides === null || overrides === undefined) return valid;
  if (!isMap(overrides)) {
    warnings.push(MAP_WARNING);
    return valid;
  }
  for (const key of Object.keys(overrides).sort()) {
    const value = overrides[key];
    if (known.has(key) && isSliceRuntime(value)) valid.set(key, value);
    else warnings.push(overrideWarning(key));
  }
  return valid;
}

/**
 * Decide native or Node per slice. Precedence: unavailable native target,
 * release `node_slices` exclusion, explicit override, default native.
 * `slices` is the complete known slice list; unknown override keys warn.
 */
export function resolveSlices(
  overrides: unknown,
  nodeSlices: readonly string[] | null | undefined,
  nativeAvailable: boolean,
  slices: readonly string[],
): SliceResolution {
  const warnings: string[] = [];
  const valid = validOverrides(overrides, new Set(slices), warnings);
  const excluded = new Set(nodeSlices ?? []);
  const decisions: Record<string, SliceDecision> = {};
  for (const name of slices) {
    const override = valid.get(name);
    if (!nativeAvailable)
      decisions[name] = { runtime: "node", reason: "native target unavailable" };
    else if (excluded.has(name))
      decisions[name] = { runtime: "node", reason: "release node_slices exclusion" };
    else if (override !== undefined)
      decisions[name] = { runtime: override, reason: "explicit override" };
    else decisions[name] = { runtime: "native", reason: "default native preference" };
  }
  return { decisions, warnings };
}
