// `--approved --to`: the rung the user approved (`_approved_target`), its refusals, and the offer
// a rung names (`_match_catalog_offer`).
import { strip, type YamlMap } from "../core/yaml.ts";
import { pythonRegex } from "../parity/regex.ts";
import * as models from "../reviewer-selection/entry.ts";
import {
  offerContext,
  requireDefaultTier,
  reviewStage,
  rungScore,
  shown,
  type Current,
  type Escalation,
  type EscalationHost,
  type Step,
} from "./escalate-step.ts";
import { parseRung, type Rung } from "./inputs.ts";
import { EFFORTS, noteLines, quota, type Scan } from "./rank.ts";
import { action, deferNow, handled, type RoutingResult } from "./types.ts";

export { effortStep } from "./escalate-model.ts";
export { currentRoute } from "./escalate-step.ts";

const UTC = pythonRegex(String.raw`(?:Z|\+00:00)\Z`);

export const fix = (problem: string, what: string, notes: string[] = []): RoutingResult =>
  handled(1, [...notes, "error: " + problem, action(`fix ${what} and rerun escalate`)]);

/** The exact route, or the one offer of that catalog model in the provider. */
export function matchOffer(
  pairs: readonly string[],
  lookup: models.Resolve,
  rung: Rung,
): { pair?: string | undefined; ambiguous: boolean } {
  const offers = new Map<string, string>();
  for (const pair of pairs) {
    const cut = pair.indexOf(":");
    const advertised = pair.slice(0, cut);
    if (advertised.toLowerCase() !== rung.provider.toLowerCase()) continue;
    const raw = strip(pair.slice(cut + 1));
    if (advertised === rung.provider || !offers.has(raw)) offers.set(raw, pair);
  }
  if (offers.has(rung.model)) return { pair: offers.get(rung.model), ambiguous: false };
  const [model, ambiguous] = lookup(rung.model, false, true);
  if (model === undefined) return { ambiguous };
  const [first, ...more] = [...offers].filter(([raw]) => lookup(raw, true, true)[0] === model);
  return { pair: more.length > 0 ? undefined : first?.[1], ambiguous: more.length > 0 };
}

/** The refusal of `--approved` without a catalog `--to`, or of `--to` alone. */
export function unpaired(
  approved: boolean,
  toRaw: string,
  lookup: models.Resolve,
): RoutingResult | undefined {
  const to = parseRung(toRaw);
  const known = to !== undefined && lookup(to.model, true, true)[0] !== undefined;
  return approved !== (toRaw !== "") || known !== approved
    ? fix(
        "--approved and --to (a catalog provider:model@effort) go together",
        "--approved --to <provider:model@effort> (the rung the user approved)",
      )
    : undefined;
}

/** Ends the call with a refusal, after the lines and checks every answer gets. */
type Refuse = (answer: RoutingResult) => never;
type Target = Record<"pair" | "provider" | "mid" | "effort", string> & {
  model: models.CatalogModel;
};

/** `_capacity_wait` when the target's model is in a capacity backoff. */
function capacityWait({ mid, model }: Target, pool: YamlMap, now: models.Now, refuse: Refuse) {
  const cooling = models.modelGroup(pool, mid, model)?.get("_capacity_models");
  if (!(cooling instanceof Map)) return;
  const keys = models.modelKeys(mid, model);
  let end = 0;
  cooling.forEach((value, key) => {
    if (keys.has(models.norm(key))) end = Math.max(end, models.parseTime(value, now) ?? 0);
  });
  if (end <= now.ms) return;
  const stamp = `${new Date(end).toISOString().slice(0, 19)}+00:00`;
  const minutes = Math.floor((Math.floor((end - now.ms) / 1000) + 59) / 60);
  const wait = `until ${stamp} (${minutes}m remaining), then rerun escalate`;
  refuse(handled(3, [action(`wait for capacity backoff ${wait}`)]));
}

/** The refusals before the pool is read: the offer and the direction of the step. */
function resolveTarget(
  host: EscalationHost,
  { rung: from, model: old }: Current,
  to: Rung,
  pairs: readonly string[],
  refuse: Refuse,
): Target {
  const { pair, ambiguous } = matchOffer(pairs, host.resolve, to);
  if (pair === undefined) {
    const problem = `--to pair ${ambiguous ? "is ambiguous" : "does not match current discovery"}`;
    return refuse(fix(problem, "--to (an exact provider:model@effort from --available)"));
  }
  const provider = pair.slice(0, pair.indexOf(":"));
  const mid = strip(pair.slice(provider.length + 1));
  const [model] = host.resolve(to.model, true, true);
  if (model === undefined || host.resolve(mid, true, true)[0] !== model)
    deferNow("approved escalation route needs Python");
  const [before, after] = [rungScore(old, from.effort), rungScore(model, to.effort)];
  if (before.value !== undefined && after.value !== undefined && after.value <= before.value) {
    const scores = `${String(after.raw)}, not above the current ${String(before.raw)}`;
    refuse(fix(`--to scores ${scores}`, "--to (a rung scoring above --current)"));
  }
  if (model === old && EFFORTS.indexOf(to.effort) <= EFFORTS.indexOf(from.effort)) {
    const problem = "--to is the current model at the same or a lower effort";
    refuse(fix(problem, "--to (a higher effort or another model)"));
  }
  return { pair, provider, mid, model, effort: to.effort };
}

/** Python prints a model's lock in the offset it was written with; the shared note uses UTC. */
function requireUtcLock({ mid, model }: Target, pool: YamlMap): void {
  const locks = models.modelGroup(pool, mid, model)?.get("exhausted_models");
  if (!(locks instanceof Map)) return;
  if ([...locks.values()].some((end) => typeof end !== "string" || !UTC.test(end)))
    deferNow("a model lock ends at another offset");
}

/** `_eligible_offer` for an approved rung: returns when current policy and grants admit it. */
function requireEligible(host: EscalationHost, call: Escalation, target: Target, refuse: Refuse) {
  const { pair, provider, mid, model, effort } = target;
  const context = offerContext(host, call);
  const { assets, resolve, now } = context;
  const notes: Scan["notes"] = [];
  const note = (reason: string): undefined => void notes.push([pair, reason]);
  const usable = quota(context, `${host.view.poolId(provider)}:${mid}`, model, note);
  if (usable !== undefined) {
    const grants = models.standingEmergencyAccess(assets, host.catalog, now);
    const access = grants(model, provider, host.view.poolId);
    const coordinator = call.role === "orchestrator" && model.get("coordinator") === true;
    const open = (held: ReadonlySet<string | null>) =>
      !coordinator && !models.instanceBlocked(usable.pool, held, mid, model, resolve).has(effort);
    if (access.allowed && open(access.blocked)) return requireDefaultTier(assets, usable.pool);
    if (open(new Set())) {
      const id = model.get("id");
      if (typeof id !== "string") deferNow("the approved model ID needs Python");
      const grant = model.get("cost") === "emergency" ? id : `${id}@${effort}`;
      const act = `activate the user-approved preferences.approved_emergency grant for ${grant}; rerun escalate with the same --approved --to, then verify with dispatch-check --selection using the printed ID`;
      refuse(handled(3, [action(act)]));
    }
    if (!access.allowed) note("emergency, skipped");
    else if (coordinator) note("coordinator mode excluded: adds a second coordinator under yours");
  }
  const problem = "--to is unavailable under current selection policy";
  refuse(fix(problem, "--to (an eligible offered model and effort)", noteLines(notes)));
}

/** Resolves and checks an approved target, in the order Python refuses one. */
export function approvedStep(
  host: EscalationHost,
  call: Escalation,
  current: Current,
  pairs: readonly string[],
  refuse: Refuse,
): Step {
  const to = call.to ?? deferNow("missing approved target");
  const target = resolveTarget(host, current, to, pairs, refuse);
  const { pair, provider, model } = target;
  const poolId = host.view.poolId(provider);
  const { pool } = models.providerState(host.view.assets, poolId, host.now);
  if (poolId !== provider && pool.get("id") !== poolId)
    deferNow("approved escalation pool needs Python");
  capacityWait(target, pool, host.now, refuse);
  if (pool.size === 0 && host.resolve(target.mid, false, true)[0] === undefined)
    refuse(fix(`--to pair ${pair} needs a provider entry in assets.yaml`, "assets.yaml and --to"));
  if (reviewStage(host, call, model) === undefined) {
    const problem = "--to is the implementer's model or cannot establish independence";
    refuse(fix(problem, "--to (an independent model)"));
  }
  requireUtcLock(target, pool);
  requireEligible(host, call, target, refuse);
  const switched = provider.toLowerCase() !== current.rung.provider.toLowerCase();
  return {
    to: shown(`${provider}:${target.mid}`, to.effort),
    score: rungScore(model, to.effort).raw,
    pool: poolId,
    cross: call.role === "orchestrator" && switched ? "at this phase boundary " : "",
  };
}

/** The receipt keeps the advertised route, while the companion canonicalizes plain aliases. */
export function canonicalRung(host: EscalationHost, rung: string): string {
  const at = rung.lastIndexOf("@");
  const pair = rung.slice(0, at);
  const effort = rung.slice(at + 1);
  const cut = pair.indexOf(":");
  const mid = strip(pair.slice(cut + 1));
  const [model] = host.resolve(mid, false, true);
  const id = model?.get("id");
  const aliases = model?.get("aliases");
  const qualified = mid.includes("/") || mid.includes(":");
  const declared =
    Array.isArray(aliases) &&
    aliases.some((alias) => typeof alias === "string" && alias.toLowerCase() === mid.toLowerCase());
  const canonical =
    typeof id === "string" && !(qualified && declared && id.toLowerCase() !== mid.toLowerCase())
      ? id
      : mid;
  return `${pair.slice(0, cut)}:${canonical}@${effort}`;
}
