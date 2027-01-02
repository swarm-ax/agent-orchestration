import { rankLaunchLadder } from "../commands-routing/launch-ladder.ts";
import { candRef, capNotes, noteLines, offerRef } from "../commands-routing/rank.ts";
import { rankReviewer, sameFamily } from "../commands-routing/reviewer-rank.ts";
import { loadSelectHost, type SelectHost } from "../commands-routing/select-host.ts";
import { rankImplementer } from "../commands-routing/tracked-rank.ts";
// Pure model resolution for `orch launch` (LN-2, #618): role-based ranking over `commands-routing`.
// Never writes payloads, gates, or ledger rows; unported edge cases fail closed via `deferNow`.
import {
  catalogModels,
  Defer,
  exposedModels,
  families,
  pools,
  providerConfig,
  resolveImplementer,
  tierFloors,
  type Catalog,
} from "../reviewer-selection/entry.ts";
import {
  capabilityOf,
  classifyRubric,
  COMPLEXITIES,
  effortOptionKey,
  resolveLaunchHarness,
  t3SelectionOptions,
  validateRawOffers,
  type RubricInfo,
  type SelectionOption,
} from "./launch-resolve-options.ts";
import type { ParsedLaunchSpec } from "./launch-spec.ts";
import { pyStrip } from "./pycompat.ts";
import { deferNow, type DispatchEnv } from "./result.ts";

/** @public Re-exported for launch tests and upcoming LN-5 wiring. */
export { classifyRubric, effortOptionKey, t3SelectionOptions };
export { resolveLaunchHarness };

type RoutingEnv = Parameters<typeof loadSelectHost>[0];
type RoutingClock = NonNullable<RoutingEnv["clock"]>;
type LaunchResolveInput = {
  spec: ParsedLaunchSpec;
  env: DispatchEnv;
  cliAvailable?: string | undefined;
  cliHarness?: string | undefined;
  excludeProviders?: readonly string[] | undefined;
  noProbe?: boolean | undefined;
  briefOutput?: boolean | undefined;
  clock?: RoutingClock | undefined;
  ledger?: string | undefined;
};
type OfferFields = {
  provider: string;
  model: string;
  catalogId: string;
  capability?: number;
  measuredCost?: readonly number[] | undefined;
  effort: string;
  poolId: string;
  roleHeading: string;
  notes: readonly string[];
  candidates: readonly string[];
  sameRungs?: readonly string[];
  switchRung?: string | undefined;
  maxEscalations?: number;
  unflaggedFindings?: number;
  reviewerStage?: 1 | 2 | 3;
  reviewerTier?: string | undefined;
  nativeReview?: boolean | undefined;
};
type LaunchOffer = OfferFields &
  Omit<RubricInfo, "total"> & {
    kind: "resolved";
    serviceTier: "default";
    codexModelFamily: string | undefined;
    codexPool: Catalog | undefined;
    ref: string;
    displayRef: string;
    harness: string;
    isCodex: boolean;
    effortKey: string | undefined;
    selectionOptions: readonly SelectionOption[];
    sameRungs: readonly string[];
    maxEscalations: number;
    preNotes: readonly string[];
  };
type LaunchGateInputs = {
  offers: readonly string[];
  catalog: Catalog;
  providers?: (SelectHost["assets"] extends Map<string, infer V> ? V : never) | undefined;
};
export type LaunchResolveRefusal = {
  kind: "no-offers" | "no-dispatchable-model" | "missing-effort-key" | "malformed-offers";
  exitCode: 1 | 2 | 3;
  gateReason?: "no-offers" | "no-dispatchable-model" | undefined;
  action: string;
  preNotes: readonly string[];
  notes: readonly string[];
  errors?: readonly string[] | undefined;
  gate?: LaunchGateInputs | undefined;
};
export type LaunchResolveResult = LaunchOffer | LaunchResolveRefusal;
type ResolveCtx = Pick<LaunchOffer, "harness" | "isCodex" | "preNotes"> & {
  host: SelectHost;
  briefOutput: boolean;
  info: RubricInfo;
  availArg: string;
  preNotes: string[];
  finish: (fields: OfferFields) => LaunchResolveResult;
};

const modelOf = (pair: string): string => pyStrip(pair.slice(pair.indexOf(":") + 1));
const rungText = (p: string, pair: string, e: string): string => `${p}:${modelOf(pair)}@${e}`;
const toRoutingEnv = (env: DispatchEnv, clock?: RoutingClock, ledger?: string): RoutingEnv => ({
  cwd: env.cwd,
  assetsPath: env.assetsPath,
  repoRoot: env.repoRoot,
  env: env.env ?? {},
  selectCapture: undefined,
  ledgerPath: ledger,
  clock,
});
const noDispatch = (
  selCmd: string,
  preNotes: string[],
  notes: readonly string[],
  offers: readonly string[],
  ctx: ResolveCtx,
  providers?: LaunchGateInputs["providers"],
): LaunchResolveRefusal => ({
  kind: "no-dispatchable-model",
  exitCode: 3,
  gateReason: "no-dispatchable-model",
  action: `run ${selCmd} and follow its action line; launch only resolves a dispatchable model`,
  preNotes,
  notes,
  gate: { offers, catalog: ctx.host.catalog, providers },
});

function modelFamily(catalog: Catalog, id: string): string | undefined {
  const family = catalogModels(catalog)
    .find((model) => model.get("id") === id)
    ?.get("family");
  return typeof family === "string" ? family : undefined;
}

function buildOffer(ctx: ResolveCtx, fields: OfferFields): LaunchResolveResult {
  const { host, harness, isCodex, briefOutput, info, preNotes } = ctx;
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
    codexModelFamily: isCodex ? modelFamily(host.catalog, fields.catalogId) : undefined,
    codexPool: isCodex ? providerConfig(pools(host.assets), fields.provider) : undefined,
    ref: `${fields.provider}:${fields.model}@${fields.effort}`,
    displayRef: offerRef(fields.provider, fields.model, fields.effort),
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
    maxEscalations: fields.maxEscalations ?? 2,
    preNotes,
  };
}

function resolveOrchestrator(
  input: LaunchResolveInput,
  avail: readonly string[],
  ctx: ResolveCtx,
): LaunchResolveResult {
  const { spec } = input;
  const { complexity, risk, orchTier } = ctx.info;
  const coord = spec.rubric.coordination;
  if (avail.length === 0)
    return noDispatch(
      `select --role orchestrator --coordination ${coord} --available ${ctx.availArg}`,
      ctx.preNotes,
      [],
      avail,
      ctx,
    );
  const ladder = rankLaunchLadder(
    {
      coordination: String(coord),
      risk,
      pairs: avail,
      ladder: spec.ladder,
      maxEscalations: spec.caps.maxEscalations,
    },
    ctx.host,
  );
  const chosen = ladder.same[0] ?? deferNow("missing orchestrator rung");
  const sameRungs = ladder.same.map((r) => candRef(r.row, r.effort));
  const sw = ladder.switchRung;
  return ctx.finish({
    provider: chosen.row.provider,
    model: modelOf(chosen.row.pair),
    catalogId: chosen.row.id,
    capability: chosen.score,
    effort: chosen.effort,
    poolId: chosen.row.pool,
    roleHeading: `role: orchestrator · ${complexity}/${risk} · tier ${orchTier} (coordination ${coord})`,
    sameRungs,
    switchRung: sw ? candRef(sw.row, sw.effort) : undefined,
    maxEscalations: ladder.maxEscalations,
    unflaggedFindings: ladder.unflaggedFindings,
    notes: ladder.notes,
    candidates: sameRungs,
  });
}

function resolveReviewer(
  spec: ParsedLaunchSpec,
  avail: readonly string[],
  ctx: ResolveCtx,
  cliAvailable: string | undefined,
): LaunchResolveResult {
  const { complexity, risk } = ctx.info;
  const bump = risk === "high" ? 1 : 0;
  if (spec.implementer === undefined) deferNow("missing reviewer implementer");
  const implModel = resolveImplementer(ctx.host.catalog, spec.implementer);
  if (implModel === undefined) deferNow("unknown implementer");
  const cliList =
    cliAvailable === undefined
      ? undefined
      : cliAvailable
          .split(",")
          .map(pyStrip)
          .filter((pair) => pair !== "");
  const exposed =
    cliList === undefined ? undefined : exposedModels(ctx.host.catalog, ctx.host.assets, cliList);
  const nativeReview = exposed !== undefined && families(exposed).size === 1;
  const known = exposed === undefined || exposed.includes(implModel);
  const implId = implModel.get("id") as string;
  // Python also records a held gate for this refusal.
  if (avail.length === 0) deferNow("Review-skip removed every offer");
  const pick = rankReviewer(
    {
      available: avail,
      discovery: cliList ?? avail,
      implementer: spec.implementer,
      complexity,
      risk,
      untracked: true,
    },
    ctx.host,
  );
  if (pick.hasSkipNotes === true) deferNow("reviewer skip notes need Python");
  const at = pick.rung.lastIndexOf("@");
  const colon = at > 0 ? pick.rung.slice(0, at).indexOf(":") : -1;
  if (at <= 0 || colon <= 0) deferNow("malformed resolved rung");
  const rt = `T${Math.min(4, COMPLEXITIES.indexOf(complexity) + 1 + bump + bump)}`;
  const dropped = new Set([
    ...sameFamily(pick.stage, false, rt),
    ...sameFamily(pick.stage, true, rt),
  ]);
  const implLabel = known ? implId : "previous implementation";
  return ctx.finish({
    provider: pick.rung.slice(0, colon),
    model: pick.rung.slice(colon + 1, at),
    catalogId: pick.catalogId,
    capability: capabilityOf(pick.scoreBreakdown.get(pick.rung)),
    effort: pick.effort,
    poolId: pick.poolId,
    roleHeading: `role: reviewer · ${complexity}/${risk} · tier ${rt} (implementer ${implLabel})`,
    notes: pick.notes.filter((note) => !dropped.has(note)),
    reviewerStage: pick.stage,
    reviewerTier: rt,
    nativeReview,
    candidates: pick.candidates,
  });
}

function resolveWorker(
  spec: ParsedLaunchSpec,
  avail: readonly string[],
  ctx: ResolveCtx,
  cliAvailable: string | undefined,
): LaunchResolveResult {
  const { complexity, risk } = ctx.info;
  const bump = risk === "high" ? 1 : 0;
  if (spec.role !== "implementer") return resolveReviewer(spec, avail, ctx, cliAvailable);
  type EmptyOffers = Parameters<NonNullable<Parameters<typeof rankImplementer>[0]["onEmpty"]>>[0];
  let empty: EmptyOffers | undefined;
  const ranked =
    avail.length === 0
      ? undefined
      : rankImplementer(
          {
            available: avail,
            implementer: "",
            complexity,
            risk,
            untracked: true,
            onEmpty: (offers) => {
              empty = offers;
            },
          },
          ctx.host,
          ctx.harness,
          "launch",
        );
  if (ranked === undefined) {
    const preNotes =
      empty === undefined ? ctx.preNotes : [...ctx.preNotes, ...capNotes([...empty.scan.granted])];
    const notes = empty === undefined ? [] : noteLines(empty.scan.notes);
    return noDispatch(
      `select --complexity ${complexity} --risk ${risk} --available ${ctx.availArg}`,
      preNotes,
      notes,
      avail,
      ctx,
      empty?.hasCooldown === true ? empty.assets.get("providers") : undefined,
    );
  }
  const tier = `T${Math.min(4, COMPLEXITIES.indexOf(complexity) + 1 + bump)}`;
  if (!tierFloors(ctx.host.assets).has(tier)) deferNow("unknown implementer tier");
  const { row } = ranked;
  return ctx.finish({
    provider: row.provider,
    model: modelOf(row.pair),
    catalogId: row.id,
    capability: row.key[11] as number,
    measuredCost: ranked.measured.get(row),
    effort: row.effort,
    poolId: ranked.poolId(row.provider),
    roleHeading: `role: implementer · ${complexity}/${risk} · tier ${tier}`,
    notes: ranked.notes,
    candidates: ranked.rows.map((r) => rungText(r.provider, r.pair, r.effort)),
  });
}

/** Pure model resolution for `orch launch` (no writes); fails closed via `deferNow`. */
export function resolveLaunchModel(input: LaunchResolveInput): LaunchResolveResult {
  const { spec, env, cliAvailable, cliHarness, excludeProviders = [], noProbe = false } = input;
  const { harness, isCodex } = resolveLaunchHarness(cliHarness, spec.harness);
  const raw = validateRawOffers(cliAvailable, spec.available);
  if (!Array.isArray(raw)) {
    return {
      kind: "malformed-offers",
      exitCode: 1,
      action: "fix available and rerun launch",
      preNotes: [],
      notes: [],
      errors: raw.errors,
    };
  }
  if (!noProbe) deferNow("probe runs before launch resolution");
  if (env.repoRoot === "") deferNow("checkout root");
  try {
    const host = loadSelectHost(
      toRoutingEnv(env, input.clock, input.ledger),
      spec.repo ?? "",
      undefined,
      {
        untracked: { harness, ownOrchestratorPrefs: true },
      },
    );
    if (host.pendingDefer !== undefined) deferNow(host.pendingDefer);
    const excluded = new Set(excludeProviders);
    const avail = raw.filter((pair) => !excluded.has(pair.slice(0, pair.indexOf(":"))));
    const info = classifyRubric(spec.rubric, host.assets);
    const csv = avail.join(",");
    const preNotes: string[] = [];
    const ctx: ResolveCtx = {
      host,
      harness,
      isCodex,
      briefOutput: input.briefOutput ?? false,
      info,
      availArg: csv.length <= 80 ? csv : "<available>",
      preNotes,
      finish: (fields) => buildOffer(ctx, fields),
    };
    if (spec.role === "orchestrator") return resolveOrchestrator(input, avail, ctx);
    const ignored = [
      ...(spec.ladder !== undefined && spec.ladder !== "auto" ? ["ladder"] : []),
      ...(spec.caps.maxEscalations !== undefined ? ["caps.max_escalations"] : []),
    ];
    if (ignored.length > 0)
      preNotes.push(`note: ignored for role ${spec.role}: ${ignored.join(", ")}`);
    return resolveWorker(spec, avail, ctx, cliAvailable);
  } catch (error) {
    if (error instanceof Defer) return deferNow(error.message);
    throw error;
  }
}
