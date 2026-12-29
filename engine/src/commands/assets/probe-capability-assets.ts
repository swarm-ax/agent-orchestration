import { preference } from "../../core/assets.ts";
import { splitLines } from "../../core/yaml.ts";
import { deferNow } from "../shared/result.ts";
import { cap } from "./followups-render.ts";
import { capabilityAssets } from "./probe-accounts.ts";
import { planProbeApprovals, stampUndated } from "./probe-caller.ts";
import { readCapabilityAssets, type CapabilityPlan } from "./probe-capability-file.ts";
import type { Env } from "./probe-live-args.ts";
import { finalizeAssetsText, prepareAssetsLines } from "./provider-edit.ts";
import { formatStatusNow } from "./status-now.ts";

export { callerOffset } from "../shared/caller-zone.ts";
export { hasFastTierDefault } from "./probe-accounts.ts";
export { catalogPathFromCwd, collapseParents } from "./probe-caller.ts";
export { commitCapabilityAssets } from "./probe-capability-file.ts";

const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export function planCapabilityAssets(
  path: string,
  env: Env,
  clock: { raw: string | undefined; ms: number },
  full: boolean,
  home?: string,
): CapabilityPlan {
  const base = readCapabilityAssets(path);
  const text = UTF8.decode(base);
  const { assets, notices } = capabilityAssets(text, path, env, home);
  const layout = preference(assets, "ledger.layout");
  if (layout !== undefined && layout !== "single") deferNow("ledger layout needs Python");

  const approvals = planProbeApprovals(assets, path, clock.ms);
  const original = splitLines(text);
  const nowIso = () => formatStatusNow(clock.raw, env);
  const lines = prepareAssetsLines(text, original.length === 0 ? nowIso() : "");
  const refreshed = approvals.changed ? approvals.apply(lines, nowIso()) : lines;
  const merged = finalizeAssetsText(original, refreshed) ?? text;
  const next = stampUndated(merged, assets, nowIso);
  const count = notices.length;
  const messages = cap([...approvals.notices, ...notices], full);
  return {
    base,
    ...(next === text ? {} : { bytes: Buffer.from(next, "utf8") }),
    messages,
    count,
    durability: preference(assets, "daemon.durability") === "on",
  };
}
