// Pure model resolution for `orch launch` (LN-2, #618): rubric classification, harness defaults,
// offer scoping, effort option keys, and role-based ranking over `commands-routing`. Never writes
// payloads, gates, or ledger rows; unported edge cases fail closed via `deferNow`.
import { existsSync } from "node:fs";

import { badPairs } from "../commands-routing/inputs.ts";
import { rankLadder } from "../commands-routing/ladder-rank.ts";
import { rankReviewer } from "../commands-routing/reviewer-rank.ts";
import { loadSelectHost, type SelectHost } from "../commands-routing/select-host.ts";
import { rankImplementer } from "../commands-routing/tracked-rank.ts";
import type { RoutingEnv } from "../commands-routing/types.ts";
import { preference, type YamlMap } from "../core/entry.ts";
import { strip } from "../core/yaml.ts";
import {
  Defer,
  pools,
  providerConfig,
  resolveImplementer,
  tierFloors,
  type Catalog,
} from "../reviewer-selection/entry.ts";
import type { LaunchRubric, ParsedLaunchSpec } from "./launch-spec.ts";
import { deferNow, type DispatchEnv } from "./result.ts";

const RUBRIC_KEYS = [
  "size",
  "uncertainty",
  "deps",
  "consequences",
  "verification",
  "coordination",
] as const;
const EFFORT_KEYS: readonly (readonly [string, string])[] = [
  ["claudeAgent", "effort"],
  ["codex", "reasoningEffort"],
  ["antigravity", "thought_level"],
];
const ORCH_TIERS = ["T1", "T2", "T3"] as const;
const COMPLEXITIES = ["trivial", "standard", "hard", "frontier"] as const;
const RISKS = ["low", "medium", "high"] as const;

export type RubricInfo = {
  complexity: (typeof COMPLEXITIES)[number];
  risk: (typeof RISKS)[number];
  orchTier: string;
  total: number;
  rubricStr: string;
};
export type SelectionOption = { id: string; value: string | boolean };
export type LaunchResolveInput = {
  spec: ParsedLaunchSpec;
  env: DispatchEnv;
  cliAvailable?: string | undefined;
  cliHarness?: string | undefined;
  excludeProviders?: readonly string[] | undefined;
  noProbe?: boolean | undefined;
  briefOutput?: boolean | undefined;
};
export type LaunchOffer = {
  kind: "resolved";
  provider: string;
  model: string;
  catalogId: string;
  effort: string;
  serviceTier: "default";
  ref: string;
  poolId: string;
  harness: string;
  isCodex: boolean;
  effortKey: string | undefined;
  selectionOptions: readonly SelectionOption[];
  roleHeading: string;
  complexity: RubricInfo["complexity"];
  risk: RubricInfo["risk"];
  orchTier: string;
  rubricStr: string;
  sameRungs: readonly string[];
  switchRung: string | undefined;
  maxEscalations: number;
  preNotes: readonly string[];
  notes: readonly string[];
  reviewerStage?: 1 | 2 | 3 | undefined;
  candidates: readonly string[];
};
export type LaunchResolveRefusal = {
  kind: "no-offers" | "no-dispatchable-model" | "missing-effort-key";
  exitCode: 1 | 2 | 3;
  gateReason?: "no-offers" | "no-dispatchable-model" | undefined;
  action: string;
  preNotes: readonly string[];
  notes: readonly string[];
  errors?: readonly string[] | undefined;
};
export type LaunchResolveResult = LaunchOffer | LaunchResolveRefusal;

/** Pure rubric math matching `orch_dispatch_orchestrator._classify_rubric`. */
export function classifyRubric(rubric: LaunchRubric, assets?: YamlMap): RubricInfo {
  if (assets !== undefined && preference(assets, "orchestrator") !== undefined)
    deferNow("orchestrator preferences");
  const total = rubric.size + rubric.uncertainty + rubric.deps + rubric.verification;
  const complexity =
    total <= 1
      ? COMPLEXITIES[0]
      : total <= 3
        ? COMPLEXITIES[1]
        : total <= 6
          ? COMPLEXITIES[2]
          : COMPLEXITIES[3];
  const risk = RISKS[rubric.consequences] ?? deferNow("invalid consequences score");
  const orchTier = ORCH_TIERS[rubric.coordination] ?? deferNow("invalid coordination");
  return {
    complexity,
    risk,
    orchTier,
    total,
    rubricStr: RUBRIC_KEYS.map((k) => `${k}=${rubric[k]}`).join(","),
  };
}

/** Resolve effective harness and whether Codex execution semantics apply. */
export function resolveLaunchHarness(
  cliHarness: string | undefined,
  specHarness: string,
): { harness: string; isCodex: boolean } {
  const harness = strip(cliHarness ?? "") || strip(specHarness) || "t3";
  return { harness, isCodex: harness === "codex" };
}

const poolRow = (assets: YamlMap, provider: string) =>
  Array.isArray(assets.get("providers")) ? providerConfig(pools(assets), provider) : undefined;

/** Effort option key matching `orch_dispatch_launch._effort_option_key`. */
export function effortOptionKey(assets: YamlMap, provider: string): string | undefined {
  const pool = poolRow(assets, provider);
  const configured = pool?.get("effort_key");
  if (typeof configured === "string" && strip(configured) !== "") return strip(configured);
  const id = typeof pool?.get("id") === "string" ? (pool.get("id") as string) : "";
  return EFFORT_KEYS.find(([pfx]) => provider.startsWith(pfx) || id.startsWith(pfx))?.[1];
}

/** T3 selection options matching `orch_dispatch_launch._t3_selection_options`. */
export function t3SelectionOptions(
  _catalog: Catalog,
  assets: YamlMap,
  provider: string,
  effortKey: string,
  effort: string,
  tier: string,
): SelectionOption[] {
  if (poolRow(assets, provider)?.has("t3_tier_option") === true)
    deferNow("provider quirk t3_tier_option");
  const options: SelectionOption[] = [{ id: effortKey, value: effort }];
  if (provider.startsWith("codex") || tier === "fast")
    options.push({ id: "serviceTier", value: tier });
  return options;
}

const modelOf = (pair: string) => strip(pair.slice(pair.indexOf(":") + 1));
const rungText = (p: string, pair: string, e: string) => `${p}:${modelOf(pair)}@${e}`;
const toRoutingEnv = (env: DispatchEnv): RoutingEnv => ({
  cwd: env.cwd,
  assetsPath: env.assetsPath,
  repoRoot: env.repoRoot,
  env: env.env ?? {},
});

const noDispatch = (selCmd: string, preNotes: string[]): LaunchResolveRefusal => ({
  kind: "no-dispatchable-model",
  exitCode: 3,
  gateReason: "no-dispatchable-model",
  action: `run ${selCmd} and follow its action line; launch only resolves a dispatchable model`,
  preNotes,
  notes: [],
});

function buildOffer(
  host: SelectHost,
  harness: string,
  isCodex: boolean,
  briefOutput: boolean,
  info: RubricInfo,
  preNotes: string[],
  fields: Pick<
    LaunchOffer,
    | "provider"
    | "model"
    | "catalogId"
    | "effort"
    | "poolId"
    | "roleHeading"
    | "notes"
    | "candidates"
  > & { sameRungs?: readonly string[]; switchRung?: string | undefined; reviewerStage?: 1 | 2 | 3 },
): LaunchResolveResult {
  const effortKey = isCodex
    ? "model_reasoning_effort"
    : effortOptionKey(host.assets, fields.provider);
  if ((effortKey === undefined || effortKey === "") && harness === "t3" && !briefOutput) {
    return {
      kind: "missing-effort-key",
      exitCode: 1,
      action: `set effort_key on ${fields.provider} in assets.yaml and rerun launch`,
      preNotes,
      notes: fields.notes,
      errors: [
        `error: no effort option key for ${fields.provider}: set effort_key on it in assets.yaml`,
      ],
    };
  }
  const selectionOptions =
    effortKey !== undefined && effortKey !== ""
      ? t3SelectionOptions(
          host.catalog,
          host.assets,
          fields.provider,
          effortKey,
          fields.effort,
          "default",
        )
      : [];
  return {
    kind: "resolved",
    ...fields,
    serviceTier: "default",
    ref: `${fields.provider}:${fields.model}@${fields.effort}`,
    harness,
    isCodex,
    effortKey,
    selectionOptions,
    complexity: info.complexity,
    risk: info.risk,
    orchTier: info.orchTier,
    rubricStr: info.rubricStr,
    sameRungs: fields.sameRungs ?? [],
    switchRung: fields.switchRung,
    maxEscalations: 2,
    preNotes,
  };
}

function resolveRole(
  input: LaunchResolveInput,
  host: SelectHost,
  avail: readonly string[],
  info: RubricInfo,
  harness: string,
  isCodex: boolean,
): LaunchResolveResult {
  const { spec, env, briefOutput = false } = input;
  const { complexity, risk, orchTier } = info;
  const availArg = avail.join(",").length <= 80 ? avail.join(",") : "<available>";
  const preNotes: string[] = [];
  const finish = (fields: Parameters<typeof buildOffer>[6]) =>
    buildOffer(host, harness, isCodex, briefOutput, info, preNotes, fields);

  if (spec.role === "orchestrator") {
    if (spec.ladder !== undefined && spec.ladder !== "auto")
      deferNow("explicit orchestrator ladder");
    if (spec.caps.maxEscalations !== undefined) deferNow("explicit max_escalations");
    if (avail.length === 0)
      return noDispatch(
        `select --role orchestrator --coordination ${spec.rubric.coordination} --available ${availArg}`,
        preNotes,
      );
    const ladder = rankLadder(
      { coordination: String(spec.rubric.coordination), risk, ignored: [], pairs: avail },
      toRoutingEnv(env),
      harness,
      host,
    );
    const chosen = ladder.rungs[0] ?? deferNow("missing orchestrator rung");
    const sameRungs = ladder.rungs
      .filter((r) => r.row.provider === chosen.row.provider)
      .map((r) => rungText(r.row.provider, r.row.pair, r.effort));
    const sw = ladder.rungs.find((r) => r.row.provider !== chosen.row.provider);
    return finish({
      provider: chosen.row.provider,
      model: modelOf(chosen.row.pair),
      catalogId: chosen.row.id,
      effort: chosen.effort,
      poolId: chosen.row.pool,
      roleHeading: `role: orchestrator · ${complexity}/${risk} · tier ${orchTier} (coordination ${spec.rubric.coordination})`,
      sameRungs,
      switchRung: sw ? rungText(sw.row.provider, sw.row.pair, sw.effort) : undefined,
      notes: ladder.lines,
      candidates: sameRungs,
    });
  }
  const ignored = [
    ...(spec.ladder !== undefined && spec.ladder !== "auto" ? ["ladder"] : []),
    ...(spec.caps.maxEscalations !== undefined ? ["caps.max_escalations"] : []),
  ];
  if (ignored.length > 0)
    preNotes.push(`note: ignored for role ${spec.role}: ${ignored.join(", ")}`);
  const bump = risk === "high" ? 1 : 0;
  if (spec.role === "implementer") {
    const ranked =
      avail.length === 0
        ? undefined
        : rankImplementer(
            { available: avail, implementer: "", complexity, risk, untracked: true },
            host,
            harness,
          );
    if (ranked === undefined)
      return noDispatch(
        `select --complexity ${complexity} --risk ${risk} --available ${availArg}`,
        preNotes,
      );
    const { row, notes, poolId } = ranked;
    const tier = `T${Math.min(4, COMPLEXITIES.indexOf(complexity) + 1 + bump)}`;
    if (!tierFloors(host.assets).has(tier)) deferNow("unknown implementer tier");
    return finish({
      provider: row.provider,
      model: modelOf(row.pair),
      catalogId: row.id,
      effort: row.effort,
      poolId: poolId(row.provider),
      roleHeading: `role: implementer · ${complexity}/${risk} · tier ${tier}`,
      notes,
      candidates: ranked.rows.map((r) => rungText(r.provider, r.pair, r.effort)),
    });
  }
  if (spec.compiled) deferNow("compiled reviewer path filtering");
  if (spec.implementer === undefined) deferNow("missing reviewer implementer");
  const implModel = resolveImplementer(host.catalog, spec.implementer);
  if (implModel === undefined) deferNow("unknown implementer");
  if (avail.length === 0)
    return noDispatch(
      `select --role reviewer --complexity ${complexity} --risk ${risk} --implementer ${spec.implementer} --available ${availArg}`,
      preNotes,
    );
  const pick = rankReviewer(
    {
      available: avail,
      discovery: avail,
      implementer: spec.implementer,
      complexity,
      risk,
      untracked: true,
    },
    host,
  );
  if (pick.stage !== 1) deferNow("below-tier or same-family reviewer fallback");
  const at = pick.rung.lastIndexOf("@");
  const colon = at > 0 ? pick.rung.slice(0, at).indexOf(":") : -1;
  if (at <= 0 || colon <= 0) deferNow("malformed resolved rung");
  const rt = `T${Math.min(4, COMPLEXITIES.indexOf(complexity) + 1 + bump + bump)}`;
  return finish({
    provider: pick.rung.slice(0, colon),
    model: pick.rung.slice(colon + 1, at),
    catalogId: pick.catalogId,
    effort: pick.effort,
    poolId: pick.poolId,
    roleHeading: `role: reviewer · ${complexity}/${risk} · tier ${rt} (implementer ${implModel.get("id") as string})`,
    notes: pick.notes,
    reviewerStage: pick.stage,
    candidates: pick.candidates,
  });
}

/** Pure model resolution for `orch launch` (no writes); fails closed via `deferNow`. */
export function resolveLaunchModel(input: LaunchResolveInput): LaunchResolveResult {
  const { spec, env, cliAvailable, cliHarness, excludeProviders = [], noProbe = false } = input;
  const { harness, isCodex } = resolveLaunchHarness(cliHarness, spec.harness);
  const raw = (cliAvailable !== undefined ? cliAvailable.split(",") : spec.available)
    .map((entry) => strip(entry))
    .filter((entry) => entry !== "");
  if (raw.length === 0 || badPairs(raw).length > 0) deferNow("available offers need validation");
  if (!existsSync(env.assetsPath)) deferNow("no assets file");
  if (!noProbe) deferNow("probe runs before launch resolution");
  if (env.repoRoot === "") deferNow("checkout root");
  try {
    const host = loadSelectHost(toRoutingEnv(env), spec.repo ?? "", undefined, {
      untracked: { harness },
    });
    if (host.pendingDefer !== undefined) deferNow(host.pendingDefer);
    const excluded = new Set(excludeProviders);
    const avail = raw.filter((pair) => !excluded.has(pair.slice(0, pair.indexOf(":"))));
    return resolveRole(
      input,
      host,
      avail,
      classifyRubric(spec.rubric, host.assets),
      harness,
      isCodex,
    );
  } catch (error) {
    if (error instanceof Defer) return deferNow(error.message);
    throw error;
  }
}
