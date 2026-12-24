import { PROVIDER_ID } from "../../host/text.ts";
// `_tier_run_actions` for the threads at work, in one pass over the usage rows of the ledger and its
// archives. A usage row of a thread at work that names a tier other than a standard one may print
// an action and append friction to the ledger, so it defers before the lock.
import type { AssetsView } from "../../host/types.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { checkStorage } from "../ledger/log-assets.ts";
import { ledgerLines } from "../ledger/reader.ts";
import { deferNow } from "../selection/types.ts";
import { parsed } from "./extras-ledger.ts";

// A line that holds none of these cannot be a usage row with a tier.
const MAYBE = pythonRegex(String.raw`service_tier|\\`);
const STANDARD = new Set(["default", "standard", "auto"]);

export function requireNoFastRuns(
  view: AssetsView | undefined,
  ledger: string,
  active: ReadonlySet<string>,
): void {
  if (active.size === 0) return;
  if (view !== undefined) checkStorage(view.raw);
  for (const { text } of ledgerLines(ledger, { events: ["usage"] })) {
    if (!MAYBE.test(text)) continue;
    const row = parsed(text);
    if (row?.event !== "usage") continue;
    const { tier_thread: thread, service_tier: tier, provider } = row;
    if (typeof thread !== "string" || !active.has(thread) || typeof tier !== "string") continue;
    if (tier === "") continue;
    if (!STANDARD.has(tier)) deferNow("tier runs need Python");
    // `_is_fast_tier` weighs the tier under the row's pool, by its canonical ID.
    if (typeof provider === "string" && PROVIDER_ID.test(provider))
      view?.canonicalProvider(provider);
  }
}
