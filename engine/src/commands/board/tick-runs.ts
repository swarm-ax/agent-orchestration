// `_tier_run_actions` for the threads at work, in one pass over the usage rows of the ledger and its
// archives. A usage row of a thread at work that names a tier other than a standard one may print
// an action and append friction to the ledger, so it defers before the lock.
import type { YamlMap } from "../../core/yaml.ts";
import { PROVIDER_ID } from "../../host/text.ts";
import type { AssetsView } from "../../host/types.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { JsonDecodeError } from "../landing/forge/errors.ts";
import { isDict, pyJsonLoads } from "../landing/forge/py-json.ts";
import { checkStorage } from "../ledger/log-assets.ts";
import { BRACKETS, ledgerLines } from "../ledger/reader.ts";
import { Defer } from "../review/report-text.ts";
import { deferNow } from "../selection/types.ts";

// A line that holds none of these cannot be a usage row with a tier.
const MAYBE = pythonRegex(String.raw`service_tier|\\`);
const STANDARD = new Set(["default", "standard", "auto"]);

type Row = Record<string, unknown>;

/** Whether a line holds `BRACKETS` opening brackets, which the reader yields whatever its event. */
function deep(text: string): boolean {
  let count = 0;
  for (const bracket of ["{", "["])
    for (
      let at = text.indexOf(bracket);
      at >= 0 && count < BRACKETS;
      at = text.indexOf(bracket, at + 1)
    )
      count++;
  return count >= BRACKETS;
}

/**
 * What `json.loads` gives for a line, or undefined where Python skips it. `JSON.parse` reads the
 * same strings from a line it accepts that is not deep; any other line takes the Python-shaped
 * decoder, which defers where Python may raise RecursionError (the native reader stops sooner).
 */
function rowOf(text: string, nested: boolean): Row | null | undefined {
  if (!nested)
    try {
      return JSON.parse(text) as Row | null;
    } catch {
      // `NaN` or `Infinity` Python reads, or a line Python skips too.
    }
  try {
    const value = pyJsonLoads(text);
    return isDict(value) ? Object.fromEntries(value) : undefined;
  } catch (error) {
    if (error instanceof JsonDecodeError) return undefined;
    if (error instanceof Defer) return deferNow(error.message);
    throw error;
  }
}

/** The usage row a line holds, or undefined where Python reads none from it. */
function usageRow(text: string): Row | undefined {
  const nested = deep(text);
  if (!nested && !MAYBE.test(text)) return undefined;
  const row = rowOf(text, nested);
  return row?.event === "usage" ? row : undefined;
}

export function requireNoFastRuns(
  view: AssetsView | undefined,
  catalog: YamlMap,
  ledger: string,
  active: ReadonlySet<string>,
): void {
  if (active.size === 0) return;
  if (view !== undefined) checkStorage(view.raw);
  // `_tier_context` weighs a T3 run under its model's family, a dict key `_provider_quirk` looks up.
  const models = catalog.get("models");
  for (const model of Array.isArray(models) ? models : []) {
    const family = model instanceof Map ? model.get("family") : undefined;
    if (Array.isArray(family) || family instanceof Map) deferNow("catalog family needs Python");
  }
  for (const { text } of ledgerLines(ledger, { events: ["usage"] })) {
    const row = usageRow(text);
    if (row === undefined) continue;
    const { tier_thread: thread, service_tier: tier, provider } = row;
    if (typeof thread !== "string" || !active.has(thread) || typeof tier !== "string") continue;
    if (tier === "") continue;
    if (!STANDARD.has(tier)) deferNow("tier runs need Python");
    // `_is_fast_tier` weighs the tier under the row's pool, by its canonical ID.
    if (typeof provider === "string" && PROVIDER_ID.test(provider))
      view?.canonicalProvider(provider);
  }
}
