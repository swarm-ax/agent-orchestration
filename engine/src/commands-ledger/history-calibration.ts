import { dirname, join } from "node:path";

import { calibrationDataset, calibrationFit, quality, VERSION_WEIGHT } from "../outcomes/entry.ts";
import { CAP, more, shown } from "../supervision/text.ts";
import { parseFlags, text, type Spec } from "./argv.ts";
import { checkCalibration, digits } from "./history-calibration-check.ts";
import {
  calibrationAssets,
  calibrationInputs,
  calibrationRows,
} from "./history-calibration-inputs.ts";
import { compareStamp } from "./history-compare-evidence.ts";
import { deferNow, handled, refuse, type LedgerCommandResult, type LedgerEnv } from "./types.ts";

const SPEC: Spec = {
  command: "history",
  valued: {
    "--now": null,
    "--ledger": null,
    "--catalog": null,
    "--since": null,
    "--role": ["implementer", "reviewer", "orchestrator", "unknown"],
    "--complexity": ["trivial", "standard", "hard", "frontier"],
    "--risk": ["low", "medium", "high"],
  },
  switches: ["--calibration", "--check", "--full"],
  required: ["--calibration"],
};

const cmp = (a: string, b: string): number => (a < b ? -1 : Number(a > b));
const cap = (lines: string[], full: boolean): string[] =>
  full || lines.length <= CAP ? lines : [...lines.slice(0, CAP), more(lines.length - CAP)];
function checkDecay(
  fit: ReturnType<typeof calibrationFit>,
  minItems: number,
  decay: number,
  sampleCount: number,
): void {
  // Each sample contributes at most once to a tier, so the dataset size bounds its sum's term count.
  const e = (sampleCount + 8) * 2 ** -50;
  const rho = 1 - decay + e;
  for (const cells of fit.rungs.values()) {
    const tiers = new Map<string, number>();
    for (const [, { stratum, counts }] of [...cells].sort(([a], [b]) => cmp(a, b))) {
      const level = stratum[0] ?? "";
      const scaled = counts.weight * 10;
      if (Math.abs(scaled - Math.floor(scaled) - 0.5) < scaled * rho)
        deferNow("calibration rounding boundary needs Python");
      tiers.set(level, (tiers.get(level) ?? 0) + counts.weight);
    }
    for (const weight of tiers.values())
      if (weight >= minItems * (1 - e) && weight * decay <= minItems * (1 + e))
        deferNow("calibration rounding boundary needs Python");
  }
}

function report(fit: ReturnType<typeof calibrationFit>, minItems: number, full: boolean): string[] {
  const { totalItems, knownItems, coverage } = fit;
  const title = `coverage: complexity ${coverage.complexity}/${totalItems}; risk ${coverage.risk}/${totalItems}; effort ${coverage.effort}/${totalItems}; quality ${coverage.quality}/${totalItems}; joint context ${knownItems}/${totalItems}`;
  const details: string[] = [];
  const efforts: string[] = [];
  const sorted = [...fit.rungs].map(
    ([key, cells]) => [JSON.parse(key) as [string, string], cells] as const,
  );
  sorted.sort(([[a, b]], [[c, d]]) => cmp(a, c) || cmp(b, d));
  for (const [[model, effort], cells] of sorted) {
    const label = `${shown(model, 80)}@${shown(effort, 24)}`;
    const tiers = new Map<string, { weight: number; n: number }>();
    for (const [, { stratum, counts }] of [...cells].sort(([a], [b]) => cmp(a, b))) {
      const level = stratum[0] ?? "";
      const estimate = fit.estimate(model, effort, stratum);
      const { n, weight, escalated } = counts;
      const tier = tiers.get(level) ?? { weight: 0, n: 0 };
      tiers.set(level, { weight: tier.weight + weight, n: tier.n + escalated });
      const [clean, severe] = estimate.rates;
      details.push(
        `${label} ${level}/${stratum[1]}: n=${n}, weight ${digits(weight, 1)}; shrunk clean ${digits(clean * 100, 0)}%/severe ${digits(severe * 100, 0)}%; score ${digits(estimate.score * 100, 0)}% vs stratum ${digits(quality(estimate.baseline) * 100, 0)}%`,
      );
    }
    for (const [level, { weight, n }] of Array.from(tiers))
      if (weight >= minItems) efforts.push(`${label} ${level} (${n} escalated)`);
  }
  const evidence = cap(efforts, full).join("; ") || "none";
  const discounts = [...fit.discounts].map(
    ([key, count]) => [JSON.parse(key) as [string | null, string], count] as const,
  );
  discounts.sort(([[a, b]], [[c, d]]) => cmp(a ?? "", c ?? "") || cmp(b, d));
  const snapshots = discounts.map(
    ([[pool, model], count]) =>
      `snapshot discount: ${shown(pool === null || pool === "" ? "unknown" : pool, 40)}:${shown(model, 80)} ${count} attempt(s) weighted x${VERSION_WEIGHT.toFixed(2)}`,
  );
  return [title, ...cap(details, full), ...snapshots, `effort-evidence coverage: ${evidence}`];
}

export function calibrationView(argv: readonly string[], input: LedgerEnv): LedgerCommandResult {
  const flags = parseFlags(SPEC, argv);
  const role = text(flags, "--role") || "implementer";
  const now = flags.has("--now") ? compareStamp(text(flags, "--now"), true) : Date.now() * 1000;
  const source = calibrationAssets(input);
  if (now === undefined) return refuse("pass an ISO timestamp with UTC offset for --now");
  if (role !== "implementer")
    return handled(0, [
      `ok: calibration evidence unavailable for ${role}; pass --role implementer`,
    ]);
  const data = calibrationInputs(input, source, text(flags, "--catalog"), text(flags, "--ledger"));
  const { rows, persist } = calibrationRows(
    data.ledger ?? join(dirname(source.file), "ledger.jsonl"),
    source.env,
    flags.has("--now") ? undefined : now,
  );
  const { settings, catalog, canonical } = data;
  const dataset = calibrationDataset(
    rows,
    { now, canonical, aliases: data.aliases, continuationHours: source.continuationHours },
    settings.unreviewedOkWeight,
  );
  const fit = calibrationFit(dataset, catalog, settings, now);
  // Python may sample the clock up to one millisecond later than Date.now().
  if (!flags.has("--now"))
    checkDecay(
      fit,
      settings.minItems,
      2 ** (-1000 / 86_400_000_000 / settings.halfLife),
      dataset.samples.length,
    );
  const lines = report(fit, settings.minItems, flags.has("--full"));
  const answer = flags.has("--check")
    ? checkCalibration(data, dataset, rows, now, fit.covered, lines)
    : handled(0, [
        ...lines,
        `ok: calibration ${settings.mode}; ${fit.totalItems} finished attempts`,
      ]);
  if (answer.status === "handled") persist();
  return answer;
}
