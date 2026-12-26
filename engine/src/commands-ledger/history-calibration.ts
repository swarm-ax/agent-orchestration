import { dirname, join } from "node:path";

import { parseFlagsWith, type Spec } from "../commands/shared/argv.ts";
import { calibrationDataset, calibrationFit, quality } from "../outcomes/entry.ts";
import { modelsById } from "../outcomes/fit.ts";
import { CAP, more, shown } from "../supervision/text.ts";
import { text } from "./argv.ts";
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
const percent = (value: number): string => digits(value * 100, 0) + "%";

function report(fit: ReturnType<typeof calibrationFit>, minItems: number, full: boolean): string[] {
  const { totalItems, knownItems, coverage } = fit;
  const title = `coverage: complexity ${coverage.complexity}/${totalItems}; risk ${coverage.risk}/${totalItems}; effort ${coverage.effort}/${totalItems}; quality ${coverage.quality}/${totalItems}; joint context ${knownItems}/${totalItems}`;
  const details: string[] = [];
  const efforts: string[] = [];
  for (const [key, cells] of [...fit.rungs].sort(([a], [b]) => cmp(a, b))) {
    const [model = "", effort = ""] = JSON.parse(key) as string[];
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
        `${label} ${level}/${stratum[1]}: n=${n}, weight ${digits(weight, 1)}; shrunk clean ${percent(clean)}/severe ${percent(severe)}; score ${percent(estimate.score)} vs stratum ${percent(quality(estimate.baseline))}`,
      );
    }
    for (const [level, { weight, n }] of tiers)
      if (weight >= minItems) efforts.push(`${label} ${level} (${n} escalated)`);
  }
  return [
    title,
    ...cap(details, full),
    "effort-evidence coverage: " + (cap(efforts, full).join("; ") || "none"),
  ];
}

export function calibrationView(argv: readonly string[], input: LedgerEnv): LedgerCommandResult {
  const flags = parseFlagsWith(
    { token: () => {}, value: (arg) => arg !== "" && arg.isWellFormed() && !arg.includes("\0") },
    SPEC,
    argv,
  );
  const role = text(flags, "--role") || "implementer";
  if (!flags.has("--now")) return deferNow("calibration wall clock needs Python");
  if (input.env?.AO_LEDGER_CACHE !== "0" && role === "implementer")
    return deferNow("calibration cache needs Python");
  const now = compareStamp(text(flags, "--now"), true);
  const source = calibrationAssets(input);
  if (now === undefined) return refuse("pass an ISO timestamp with UTC offset for --now");
  if (role !== "implementer")
    return handled(0, [
      `ok: calibration evidence unavailable for ${role}; pass --role implementer`,
    ]);
  const data = calibrationInputs(input, source);
  const rows = calibrationRows(join(dirname(source.file), "ledger.jsonl"));
  const { settings, catalog, canonical } = data;
  const dataset = calibrationDataset(
    rows,
    { now, canonical, aliases: new Map(), continuationHours: 24 },
    settings.unreviewedOkWeight,
  );
  if (
    dataset.snapshots.length ||
    dataset.samples.some(([, reverted]) => reverted !== null) ||
    [...modelsById(catalog).values()].some((model) => model.has("prior_epoch"))
  )
    deferNow("calibration revisions or epochs need Python");
  const fit = calibrationFit(dataset, catalog, settings, now);
  const lines = report(fit, settings.minItems, flags.has("--full"));
  if (!flags.has("--check"))
    return handled(0, [
      ...lines,
      `ok: calibration ${settings.mode}; ${fit.totalItems} finished attempts`,
    ]);
  return checkCalibration(data, dataset, rows, now, fit.covered, lines);
}
