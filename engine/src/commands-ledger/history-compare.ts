import { isPrintableText } from "../commands/landing/forge/forge-text.ts";
import { parseFlagsWith, type Spec } from "../commands/shared/argv.ts";
import { strip } from "../core/yaml.ts";
import { joinAttempts, type Attempt, type Canonical } from "../outcomes/entry.ts";
import { CAP, more, shown } from "../supervision/text.ts";
import { text } from "./argv.ts";
import {
  compareEvidence,
  compareStamp,
  requireColdCache,
  type Tokens,
} from "./history-compare-evidence.ts";
import { compareInputs } from "./history-compare-inputs.ts";
import {
  comparisonMetrics,
  comparisonOutcome,
  outcomeTime,
  type Arms,
} from "./history-compare-metrics.ts";
import { deferNow, handled, refuse, type LedgerCommandResult, type LedgerEnv } from "./types.ts";

type Selector = { label: string; model: string; provider: string; effort: string };
type Selectors = readonly [Selector, Selector];

const SPEC: Spec = {
  command: "history",
  valued: {
    "--compare": null,
    "--since": null,
    "--now": null,
    "--complexity": ["trivial", "standard", "hard", "frontier"],
    "--risk": ["low", "medium", "high"],
  },
  switches: [],
  required: [],
  lastWins: ["--compare", "--since", "--now", "--complexity", "--risk"],
};
const DISTINCT = "pass two distinct model selectors as --compare MODEL[@EFFORT],MODEL[@EFFORT]";

function selectorsOf(raw: string, canonical: Canonical): Selectors {
  const [left = "", right = "", extra] = raw.split(",").map(strip);
  if (!left || !right || left === right || extra !== undefined) return refuse(DISTINCT);
  const parse = (label: string): Selector => {
    const [name = "", effort, suffix] = label.split("@");
    const cut = name.indexOf(":");
    const provider = cut < 0 ? "" : name.slice(0, cut);
    const spelling = name.slice(cut + 1);
    if (!isPrintableText(label) || (cut >= 0 && !provider) || effort === "" || suffix !== undefined)
      refuse(DISTINCT);
    const model = canonical(spelling);
    if (model === null) return refuse(DISTINCT);
    return { label: shown(label, 48), model, provider, effort: effort?.toLowerCase() ?? "" };
  };
  const [a, b] = [parse(left), parse(right)];
  if (
    a.model === b.model &&
    (!a.provider || !b.provider || a.provider === b.provider) &&
    (!a.effort || !b.effort || a.effort === b.effort)
  )
    refuse("pass two nonoverlapping model selectors in --compare");
  return [a, b];
}

/** Discover the matching arm, or whether qualification was blocked by missing evidence. */
function armOf({ rung }: Attempt, selectors: Selectors): 0 | 1 | "missing" | undefined {
  let missing = false;
  for (const index of [0, 1] as const) {
    const { model, provider, effort } = selectors[index];
    const [pool, identity, level] = rung;
    const qualifiers = [
      [provider, pool],
      [effort, level],
    ] as const;
    if (
      model !== identity ||
      qualifiers.some(([wanted, known]) => wanted !== "" && known !== null && wanted !== known)
    )
      continue;
    if (qualifiers.every(([wanted, known]) => !wanted || known !== null)) return index;
    missing = true;
  }
  return missing ? "missing" : undefined;
}

function collect(
  attempts: Attempt[],
  selectors: Selectors,
  since: number,
  { complexity, risk }: { complexity: string; risk: string },
  tokens: Tokens,
) {
  const groups = new Map<string, Arms>();
  let unattributed = 0,
    unqualified = 0;
  for (const attempt of attempts) {
    if ((complexity && complexity !== attempt.complexity) || (risk && risk !== attempt.risk))
      continue;
    const finish = outcomeTime(attempt);
    if (finish === null || finish < since) continue;
    const arm = armOf(attempt, selectors);
    if (arm === "missing") unqualified++;
    else if (arm === undefined)
      unattributed += Number(attempt.rung[1] === null && attempt.complete !== null);
    else {
      const key = `${attempt.complexity ?? "unknown"}\0${attempt.risk ?? "unknown"}`;
      const empty: Arms = [[], []];
      const arms = groups.get(key) ?? empty;
      arms[arm].push(comparisonOutcome(attempt, finish, tokens));
      groups.set(key, arms);
    }
  }
  const sorted = [...groups].sort(([a], [b]) => compareStrata(a, b));
  return { sorted, unattributed, unqualified };
}

export function compareView(argv: readonly string[], input: LedgerEnv): LedgerCommandResult {
  const flags = parseFlagsWith(
    {
      token: () => {},
      value: (value) => value !== "" && value.isWellFormed() && !value.includes("\0"),
    },
    SPEC,
    argv,
  );
  const live = !flags.has("--now");
  const now = live ? Date.now() * 1000 : compareStamp(text(flags, "--now"), true);
  const since = flags.has("--since") ? compareStamp(text(flags, "--since"), true) : -Infinity;
  const { path, canonical, aliases, continuationHours } = compareInputs(input);
  const cacheEnabled = input.env?.AO_LEDGER_CACHE !== "0";
  requireColdCache(path, cacheEnabled);
  const selectors = selectorsOf(text(flags, "--compare"), canonical);
  if (live && since !== undefined && now !== undefined && since >= now)
    deferNow("comparison wall clock needs Python");
  if (now === undefined || since === undefined || since > now)
    return refuse(
      "pass an ISO timestamp with UTC offset for --since and --now, with --since no later than --now",
    );
  const { rows, tokens } = compareEvidence(path, now, canonical, live);
  requireColdCache(path, cacheEnabled);
  const options = { aliases, canonical, now, continuationHours };
  const filters = { complexity: text(flags, "--complexity"), risk: text(flags, "--risk") };
  const groups = collect(joinAttempts(rows, options), selectors, since, filters, tokens);
  return handled(0, comparisonLines(selectors, groups));
}

function comparisonLines(selectors: Selectors, groups: ReturnType<typeof collect>): string[] {
  const { sorted, unattributed, unqualified } = groups;
  const shared = sorted
    .filter(
      ([tier, arms]) =>
        !tier.split("\0").includes("unknown") && arms[0].length * arms[1].length > 0,
    )
    .map(([, arms]) => arms);
  const banner = `standardized: ${shared.length} shared known stratum/strata (pooled item weights)`;
  const lines = [banner];
  for (const arm of [0, 1] as const) {
    const metrics = comparisonMetrics(shared, arm, true);
    lines.push(`${selectors[arm].label}: ${metrics}`);
  }
  const detail: string[] = [];
  for (const [key, arms] of sorted) {
    const [complexity, risk] = key.split("\0");
    for (const arm of [0, 1] as const) {
      if (arms[arm].length === 0) continue;
      const metrics = comparisonMetrics([arms], arm, false);
      detail.push(`complexity=${complexity} risk=${risk} ${selectors[arm].label}: ${metrics}`);
    }
  }
  lines.push(...detail.slice(0, CAP));
  if (detail.length > CAP) lines.push(more(detail.length - CAP));
  if (unattributed)
    lines.push(`advisory: ${unattributed} completion(s) lack an attributable implementer model`);
  if (unqualified)
    lines.push(
      `advisory: ${unqualified} attempt(s) with a completion lack provider or effort required by --compare`,
    );
  return [...lines, `ok: ${sorted.length} stratum/strata`];
}

// Python orders strings by Unicode code point, including supplementary characters.
function compareStrata(a: string, b: string): number {
  let index = 0;
  while (index < a.length && index < b.length) {
    const left = a.codePointAt(index) ?? 0;
    const right = b.codePointAt(index) ?? 0;
    if (left !== right) return left - right;
    index += left > 0xffff ? 2 : 1;
  }
  return a.length - b.length;
}
