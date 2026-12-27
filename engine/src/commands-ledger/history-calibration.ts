import { dirname, join } from "node:path";

import { calibrationDataset, calibrationFit, quality } from "../outcomes/entry.ts";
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
    for (const [, info] of [...cells].sort(([a], [b]) => cmp(a, b))) {
      const { stratum, counts } = info;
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
  for (const rung of sorted) {
    const [[model, effort], cells] = rung;
    const label = `${shown(model, 80)}@${shown(effort, 24)}`;
    const tiers = new Map<string, { weight: number; n: number }>();
    for (const cell of [...cells].sort(([a], [b]) => cmp(a, b))) {
      const [, { stratum, counts }] = cell;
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
    for (const bucket of tiers) {
      const [level, { weight, n }] = bucket;
      if (weight >= minItems) efforts.push(`${label} ${level} (${n} escalated)`);
    }
  }
  const evidence = cap(efforts, full).join("; ") || "none";
  return [title, ...cap(details, full), `effort-evidence coverage: ${evidence}`];
}

export function calibrationView(argv: readonly string[], input: LedgerEnv): LedgerCommandResult {
  const flags = parseFlags(SPEC, argv);
  const role = text(flags, "--role") || "implementer";
  if (input.env?.AO_LEDGER_CACHE !== "0" && role === "implementer")
    return deferNow("calibration cache needs Python");
  const now = flags.has("--now") ? compareStamp(text(flags, "--now"), true) : Date.now() * 1000;
  const source = calibrationAssets(input);
  if (now === undefined) return refuse("pass an ISO timestamp with UTC offset for --now");
  if (role !== "implementer")
    return handled(0, [
      `ok: calibration evidence unavailable for ${role}; pass --role implementer`,
    ]);
  const data = calibrationInputs(input, source);
  const rows = calibrationRows(
    join(dirname(source.file), "ledger.jsonl"),
    flags.has("--now") ? undefined : now,
  );
  const { settings, catalog, canonical } = data;
  const dataset = calibrationDataset(
    rows,
    { now, canonical, aliases: new Map(), continuationHours: 24 },
    settings.unreviewedOkWeight,
  );
  if (dataset.snapshots.length > 0 || dataset.samples.some(([, stamp]) => stamp !== null))
    deferNow("calibration revisions or snapshots need Python");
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
  if (flags.has("--check")) return checkCalibration(data, dataset, rows, now, fit.covered, lines);
  lines.push(`ok: calibration ${settings.mode}; ${fit.totalItems} finished attempts`);
  return handled(0, lines);
}
