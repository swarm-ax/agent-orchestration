import { readQueue } from "../commands/plans/item-ready.ts";
import { preference, type YamlMap, type YamlValue } from "../core/entry.ts";
import { HARNESS_ID } from "../host/text.ts";
import { requireNoOwnerDecision } from "./owner-answer.ts";
import { planGate } from "./plan-gate.ts";
import { projectFollowups } from "./select-followups.ts";
import { heldItem, selectHold } from "./select-holds.ts";
import { loadSelectHost, type SelectHost } from "./select-host.ts";
import { saveArchiveCache } from "./select-ledger.ts";
import { deferNow, lockBudget, type RoutingEnv, withoutPython } from "./types.ts";

// Only direct pool names are admitted, so no harness has to be
// inferred to resolve its private aliases. Check the union for ambiguous names.
function flattenAliases(assets: YamlMap): void {
  const providers = assets.get("providers");
  for (const pool of Array.isArray(providers) ? providers : []) {
    if (!(pool instanceof Map)) continue;
    const aliases = pool.get("aliases");
    if (!(aliases instanceof Map)) continue;
    const all: YamlValue[] = [];
    aliases.forEach((group, name) => {
      if (!HARNESS_ID.test(name) || !Array.isArray(group)) deferNow("provider aliases by harness");
      for (const alias of group) {
        if (typeof alias !== "string") deferNow("invalid provider alias");
        all.push(alias);
      }
    });
    pool.set("aliases", all);
  }
}

function copyMap(source: YamlMap): YamlMap {
  const copy: YamlMap = new Map();
  for (const [key, value] of Array.from(source)) copy.set(key, value);
  return copy;
}

// Validate the same provider and preference fields as check. Repository aliases have
// their own reader for plan holds, and these forms never issue a selection receipt.
export function projectSelectionAssets(assets: YamlMap): YamlMap {
  flattenAliases(assets);
  const ledger = preference(assets, "ledger");
  const prefs = assets.get("preferences");
  const checked = new Map(assets);
  const aliases = preference(assets, "ledger.repo_aliases");
  if (prefs instanceof Map && ledger instanceof Map && aliases instanceof Map) {
    aliases.forEach((value, key) => {
      if (!key || typeof value !== "string" || !value || aliases.has(value))
        deferNow("repository alias chain");
    });
    const copy = copyMap(ledger);
    copy.delete("repo_aliases");
    checked.set("preferences", copyMap(prefs).set("ledger", copy));
  }
  const selection = preference(assets, "selection");
  if (
    prefs instanceof Map &&
    selection instanceof Map &&
    selection.size === 1 &&
    Number.isSafeInteger(selection.get("receipt_ttl_hours")) &&
    Number(selection.get("receipt_ttl_hours")) > 0
  )
    prefs.delete("selection");
  return checked;
}

function selectedQueue(plan: string, ref: string, env: RoutingEnv) {
  const queue = readQueue(plan, [], { ...env, home: env.env.HOME ?? "" }, []);
  if ("status" in queue || queue.rows.filter((row) => row.id === ref).length !== 1)
    deferNow("open plan and stable item ID required");
  return queue;
}

function checkPlan(
  host: SelectHost,
  env: RoutingEnv,
  queue: ReturnType<typeof selectedQueue>,
  ref: string,
): () => void {
  if (queue.heldIds.has(ref)) deferNow("plan item paused");
  // review_cap.history reads rounds and cap decisions. An implementer without a run ID
  // neither binds nor reuses receipts for other events that spell the same label.
  const call = { ref, checkedPlan: queue.path };
  const at = heldItem(call, host, env);
  if (at.item.number !== undefined) deferNow("numbered plan item");
  const rows = host.rows
    .filter(
      (row) =>
        row.event === "review-round" ||
        row.event === "review-cap" ||
        (row.event === "identity-correction" && !withoutPython()),
    )
    .map((row) => {
      // A legacy local round is scoped by exact repository and stable label alone.
      if (
        row.event === "review-round" &&
        row.repo === at.repo &&
        row.ref === ref &&
        row.ref_identity === undefined
      )
        return { ...row, ref_identity: at.item.identity };
      return row;
    });
  const result = selectHold(call, { ...host, rows, unranked: [] }, env, at);
  if (result.hold !== undefined || result.advisories.length)
    deferNow("plan item review hold or advisory");
  const pass = planGate(host, ref, at.repo, lockBudget(env));
  return () => {
    if (!host.journal.directoryUnchanged(host.plansDir)) deferNow("plan changed");
    pass();
  };
}

export { requireQuietFollowups } from "./select-followups.ts";

export function implementerHost(
  env: RoutingEnv,
  plan: string,
  ref: string,
  owner: import("./owner-result.ts").OwnerOutput,
): SelectHost & { passed: () => void } {
  let selected: ReturnType<typeof selectedQueue> | undefined;
  const host = loadSelectHost(
    env,
    "",
    (early) => {
      if (!plan && !ref) return;
      if (!plan || !ref || !env.repoRoot) deferNow("plan, ref and checkout required");
      selected = selectedQueue(plan, ref, env);
      requireNoOwnerDecision(early, owner, ref, selected.file);
    },
    {
      project: (assets) => projectFollowups(projectSelectionAssets(assets)),
    },
  );
  if (preference(host.assets, "history") !== undefined) deferNow("configured implementer history");
  const grants = preference(host.assets, "approved_emergency");
  if (Array.isArray(grants) && grants.length > 0) deferNow("implementer emergency grants");
  if (preference(host.assets, "implementer_family") !== undefined)
    deferNow("configured implementer family");
  const gate = selected && checkPlan(host, env, selected, ref);
  return {
    ...host,
    passed: () => {
      gate?.();
      saveArchiveCache(host.pending, env.env);
    },
  };
}
