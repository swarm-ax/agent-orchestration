// Pure gate digest, repository label, and clock helpers for `orch launch` refusals.
import { createHash } from "node:crypto";
import { resolve } from "node:path";

import { deferStamp, sortJson } from "../commands-routing/defer-gate-digest.ts";
import { aliasRepo, repoAliases, repoKey, validRepoName } from "../commands/landing/identity.ts";
import { logCheckoutRepo } from "../commands/ledger/log-repo.ts";
import type { YamlMap } from "../core/entry.ts";
import type { LaunchResolveRefusal } from "./launch-resolve.ts";
import type { ParsedLaunchSpec } from "./launch-spec.ts";
import { deferNow, type DispatchEnv } from "./result.ts";

export type GateRefusal = LaunchResolveRefusal & { kind: "no-offers" | "no-dispatchable-model" };

export { deferStamp };

function policyJson(fields: ReadonlyMap<string, string>): string {
  const out = new Map<string, string>();
  for (const [key, value] of Array.from(fields)) {
    if (key !== "Repo-name" || !validRepoName(value))
      deferNow("launch refusal gate policy needs Python");
    out.set(key, value);
  }
  return sortJson(out, false);
}

export function gateInputsDigest(
  r: GateRefusal,
  spec: ParsedLaunchSpec,
  assets: YamlMap,
  fields: ReadonlyMap<string, string>,
): string {
  if (r.kind === "no-offers") {
    return createHash("sha256").update('{"offers":[]}').digest("hex");
  }
  const gate = r.gate;
  if (gate === undefined) deferNow("launch refusal gate digest needs Python");
  const rubric = new Map<string, number>([
    ["consequences", spec.rubric.consequences],
    ["coordination", spec.rubric.coordination],
    ["deps", spec.rubric.deps],
    ["size", spec.rubric.size],
    ["uncertainty", spec.rubric.uncertainty],
    ["verification", spec.rubric.verification],
  ]);
  const providers = gate.providers ?? assets.get("providers") ?? null;
  const models = gate.catalog.get("models") ?? null;
  const body =
    `{"models":${sortJson(models, true)}` +
    `,"offers":${sortJson(gate.offers, false)}` +
    `,"policy":${policyJson(fields)}` +
    `,"providers":${sortJson(providers, false)}` +
    `,"role":${sortJson(spec.role, false)}` +
    `,"rubric":${sortJson(rubric, false)}}`;
  return createHash("sha256").update(body).digest("hex");
}

export function resolveGateRepo(
  repoDir: string,
  assets: YamlMap,
  fields: ReadonlyMap<string, string>,
  env: DispatchEnv,
): string {
  const aliases = repoAliases(assets);
  const named = fields.get("Repo-name");
  if (named !== undefined && validRepoName(named)) return aliasRepo(named, aliases) ?? named;
  const where = { cwd: repoDir, env: env.env ?? {} };
  const fromCheckout = logCheckoutRepo(where, aliases);
  if (fromCheckout !== undefined) return fromCheckout;
  const fallback = repoKey(resolve(repoDir));
  return aliasRepo(fallback, aliases) ?? fallback;
}
