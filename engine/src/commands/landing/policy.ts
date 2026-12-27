// `_landing_policy_body`: the repository identity, the owner association and the review options a
// landing decides under (cases L3.1-L3.17).
import { preference } from "../../core/assets.ts";
import { strip, type YamlMap, type YamlValue } from "../../core/yaml.ts";
import { fingerprint } from "./args.ts";
import { given } from "./command.ts";
import { policyKey, aliasRepo, scopedLegacyRefs } from "./legacy-item-refs.ts";
import type { JsonObject, LegacyOwner } from "./ports.ts";
import { queueEnabled } from "./queue.ts";
import { repoIdentity, type PolicyInput, type RepoIdentity } from "./repo-identity.ts";
import { liveSignal, type Signal } from "./signal.ts";
import { HOLD, hold, LandingError, type GateContext, type LandingStop } from "./stop.ts";

export { legacyItemRefs } from "./legacy-item-refs.ts";

/** `_LandingPolicy` without the inputs it passes through (assets, parsed policy, ledger path). */
export type LandingPolicy = Signal &
  Omit<RepoIdentity, "expected"> & {
    readonly fixedRepo: boolean;
    readonly legacyItem: LegacyOwner["row"] | null;
    readonly approvalAssets: YamlMap;
    readonly options: JsonObject;
    readonly required: boolean;
    readonly queue: boolean;
    readonly gate: GateContext;
  };

/** Python truthiness of a YAML or JSON value. */
const truthy = (value: unknown): boolean => {
  if (value instanceof Map) return value.size > 0;
  if (Array.isArray(value)) return value.length > 0;
  return typeof value === "object" && value !== null
    ? Object.keys(value).length > 0
    : Boolean(value);
};

/** `_is_land_followup`; `str()` of a value that is not a string never starts with `!`. */
export function isLandFollowup(entry: YamlValue): boolean {
  if (!(entry instanceof Map)) return false;
  const raw = entry.get("needs");
  const need = typeof raw === "string" ? strip(raw) : truthy(raw) ? "value" : "";
  const kind = entry.get("kind");
  return (
    need !== "" && (kind === "preferred-review" || (kind === "resume" && need.startsWith("!")))
  );
}

/** The forge item's owner association, or its hold. */
function association(
  input: PolicyInput,
  { repo, aliases }: RepoIdentity,
): LegacyOwner | LandingStop | null {
  const item = input.prepared?.item;
  if (item === undefined) return null;
  const configured = preference(input.rawAssets, "review.legacy_item_refs");
  const owners = input.facts.legacyItemRefs(configured === undefined ? new Map() : configured);
  if (owners === null)
    return hold(
      "association-policy",
      HOLD + "repair preferences.review.legacy_item_refs in assets.yaml",
    );
  const owner = owners.find((entry) => policyKey(entry.item) === policyKey(item)) ?? null;
  if (owner !== null && aliasRepo(owner.row.repo, aliases) !== repo)
    return hold(
      "association-repo",
      HOLD + "use the ledger repository in the owner's legacy item association",
    );
  return owner;
}

function reviewOptions(input: PolicyInput): JsonObject {
  if (!input.loaded.invalid) return input.facts.reviewOptions(false);
  const strict = { cross_family_high_risk: "strict", scoped_cross_family_requirement: "strict" };
  return { ...input.facts.reviewOptions(true), ...strict, allow_authorized_exception: false };
}

/** An invalid `cross_family_high_risk` preference that neither a scoped requirement nor the policy overrides. */
function familyPolicyHeld(input: PolicyInput, options: JsonObject): boolean {
  const configured = preference(input.assets, "review.cross_family_high_risk");
  const preferred = configured === undefined ? false : configured;
  const project = input.policy["Review-options"];
  const declared =
    typeof project === "object" &&
    project !== null &&
    !Array.isArray(project) &&
    Object.hasOwn(project, "cross_family_high_risk");
  return (
    typeof preferred !== "boolean" &&
    preferred !== "strict" &&
    (options["scoped_cross_family_requirement"] ?? null) === null &&
    !declared
  );
}

function admitted(
  input: PolicyInput,
  signal: Signal,
  found: RepoIdentity,
): LandingPolicy | LandingStop {
  const grants: Record<string, string> = {};
  const gate = { repo: found.repo, now: found.now, grants };
  const gated = (result: LandingStop): LandingStop =>
    Object.assign({}, result, { gate: { repo: gate.repo, now: gate.now, grants: { ...grants } } });
  const owner = association(input, found);
  if (owner !== null && "rc" in owner) return gated(owner);
  if (owner !== null) grants["association"] = fingerprint(owner.row);
  const options = reviewOptions(input);
  if (familyPolicyHeld(input, options))
    return gated(
      hold(
        "family-policy",
        HOLD + "repair preferences.review.cross_family_high_risk in assets.yaml",
      ),
    );
  let reason = "risk-evidence";
  try {
    const required = truthy(options["cross_family_high_risk"]) && input.facts.highRisk();
    reason = "merge-queue";
    const queue = !given(input.a, "_observed_landing") && queueEnabled({ ...input });
    const { expected, ...identity } = found;
    const approvalAssets = input.prepared === null ? input.assets : input.rawAssets;
    const legacyItem = owner?.row ?? null;
    return {
      signal: signal.signal,
      attestation: signal.attestation,
      adapterAttestation: signal.adapterAttestation,
      ref: identity.ref,
      now: identity.now,
      aliases: identity.aliases,
      repo: identity.repo,
      names: identity.names,
      trustedNames: identity.trustedNames,
      fixedRepo: expected !== null,
      legacyItem,
      approvalAssets,
      options,
      required,
      queue,
      gate,
    };
  } catch (error) {
    if (!(error instanceof LandingError)) throw error;
    const held = gated(hold(reason, HOLD + error.message));
    return error.recovery === undefined
      ? held
      : Object.assign({}, held, { recovery: error.recovery });
  }
}

/** `_landing_policy_body`. A deadline (L3.16) comes from the adapter; B6 maps it to `checks-pending`. */
export function landingPolicy(input: PolicyInput): LandingPolicy | LandingStop {
  const followups = input.assets.get("followups");
  const pending = Array.isArray(followups) && followups.some(isLandFollowup);
  if ((input.receiptMode || pending) && scopedLegacyRefs(input.rawAssets))
    return hold(
      "association-scope",
      HOLD + "put preferences.review.legacy_item_refs in base assets.yaml",
    );
  const signal = liveSignal({ ...input });
  if ("rc" in signal) return signal;
  const found = repoIdentity(input, signal);
  return "rc" in found ? found : admitted(input, signal, found);
}
