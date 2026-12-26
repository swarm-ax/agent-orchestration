// #617 twin replay T3a: the report by form, the command and the subcommand the call records name.
// Real and generated calls are counted apart and judged apart, never added for a threshold. A
// form's source passes with at least `min` distinct calls answered equal (a call deferred without
// writing, not reproducible or whose folder is gone never counts), none diverged and none deferred
// but wrote. A form with calls that are not reproducible lists where they differ. Skipped calls
// are counted by form and reason, and the `--self-check` probes left out by their number. Lines
// hold counts and fixed words only: a command `orch.py` does not name is `other`. The report names
// the engine that ran, so no count taken on Node reads as the native binary's, and what the boxes
// leave out: the daemon, live lock holders, unnamed /tmp paths, runtime folder. It says whether the
// copies were chained, where a call equal on Python's turn never counts either.
import { subcommandOf } from "../../../src/slice-router/record.ts";
import type { Reason } from "./calls.ts";
import type { Difference } from "./compare.ts";
import type { Row, Verdict } from "./replay.ts";

const VERDICTS = [
  "answered equal",
  "deferred without writing",
  "deferred but wrote",
  "diverged",
  "no working folder",
  "not reproducible",
  "equal on Python's turn",
] as const satisfies readonly Verdict[];
const REASONS = ["variable", "pattern", "unparsed"] as const satisfies readonly Reason[];

/** One distinct call that was replayed, how many times it was made, and its row. */
export interface Replayed {
  readonly argv: readonly string[];
  readonly count: number;
  readonly row: Row;
}

interface Counts {
  distinct: number;
  total: number;
  verdicts: Record<Verdict, number>;
  /** Where the calls that are not reproducible differ. */
  unsteady: Set<Difference["where"]>;
}

interface Metrics {
  answeredNative: number;
  runnableEligible: number;
  noWorkdir: number;
  savedS: number;
  remainingDeferS: number;
  seenFlags: Map<string, number>;
  runnableFlags: Map<string, number>;
}

export interface Form {
  readonly real: Counts;
  readonly generated: Counts;
  readonly skipped: Record<Reason, number>;
  readonly metrics: Metrics;
}

/** The form of `argv`: `other` unless `known` (the commands `orch.py` takes) holds its command. */
export function formOf(
  [command = "", ...args]: readonly string[],
  known: ReadonlySet<string>,
): string {
  if (!known.has(command)) return "other";
  const sub = subcommandOf(command, args);
  return sub === undefined ? command : `${command} ${sub}`;
}

const counts = (): Counts => ({
  distinct: 0,
  total: 0,
  verdicts: Object.fromEntries(VERDICTS.map((name) => [name, 0])) as Record<Verdict, number>,
  unsteady: new Set(),
});

const metrics = (): Metrics => ({
  answeredNative: 0,
  runnableEligible: 0,
  noWorkdir: 0,
  savedS: 0,
  remainingDeferS: 0,
  seenFlags: new Map(),
  runnableFlags: new Map(),
});

const addFlags = (map: Map<string, number>, argv: readonly string[], count: number): void => {
  const seen = new Set<string>();
  for (const arg of argv.slice(1)) {
    if (!arg.startsWith("-") || arg === "-") continue;
    const flag = arg.split("=")[0] ?? arg;
    if (seen.has(flag)) continue;
    seen.add(flag);
    map.set(flag, (map.get(flag) ?? 0) + count);
  }
};

/** The forms of the calls, by name. */
export function tally(
  calls: {
    readonly real: readonly Replayed[];
    readonly generated: readonly Replayed[];
    readonly skipped: readonly { argv: readonly string[]; count: number; skip?: Reason }[];
  },
  known: ReadonlySet<string>,
): Map<string, Form> {
  const forms = new Map<string, Form>();
  const formAt = (argv: readonly string[]): Form => {
    const name = formOf(argv, known);
    const skipped = Object.fromEntries(REASONS.map((reason) => [reason, 0]));
    const form = forms.get(name) ?? {
      real: counts(),
      generated: counts(),
      skipped,
      metrics: metrics(),
    };
    forms.set(name, form as Form);
    return form as Form;
  };
  for (const source of ["real", "generated"] as const)
    for (const { argv, count, row } of calls[source]) {
      const form = formAt(argv);
      const side = form[source];
      side.distinct++;
      side.total += count;
      side.verdicts[row.verdict]++;
      if (row.verdict === "not reproducible")
        for (const { where } of row.differences) side.unsteady.add(where);
      if (source !== "real") continue;
      addFlags(form.metrics.seenFlags, argv, count);
      if (row.verdict === "no working folder") form.metrics.noWorkdir += count;
      else {
        form.metrics.runnableEligible += count;
        addFlags(form.metrics.runnableFlags, argv, count);
        if (row.verdict === "answered equal") {
          form.metrics.answeredNative += count;
          form.metrics.savedS +=
            (count * Math.max(0, (row.pythonMs ?? 0) - (row.engineMs ?? 0))) / 1000;
        } else if (row.verdict === "deferred without writing") {
          form.metrics.remainingDeferS += (count * (row.pythonMs ?? 0)) / 1000;
        }
      }
    }
  for (const { argv, count, skip } of calls.skipped)
    if (skip !== undefined) {
      const form = formAt(argv);
      form.skipped[skip] += count;
      addFlags(form.metrics.seenFlags, argv, count);
    }
  return new Map([...forms].sort(([a], [b]) => (a < b ? -1 : 1)));
}

function reprOf({ real, skipped, metrics: m }: Form) {
  const unresolvedVar = skipped.variable;
  const denom = m.runnableEligible + unresolvedVar;
  const nativeObserved = m.runnableEligible === 0 ? 0 : m.answeredNative / m.runnableEligible;
  const nativeLowerBound = denom === 0 ? 0 : m.answeredNative / denom;
  const r1Failed = denom > 0 && unresolvedVar / denom > 0.15 && nativeLowerBound < 0.8;
  const totalSeen = real.total + skipped.variable + skipped.pattern + skipped.unparsed;
  const stratumBias = [...m.seenFlags]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .flatMap(([flag, seenCount]) => {
      if (totalSeen === 0 || seenCount / totalSeen < 0.1) return [];
      const seenShare = seenCount / totalSeen;
      const runnableShare =
        m.runnableEligible === 0 ? 0 : (m.runnableFlags.get(flag) ?? 0) / m.runnableEligible;
      return runnableShare < seenShare / 2 ? [flag] : [];
    });
  return {
    nativeObserved,
    nativeLowerBound,
    unresolvedVar,
    noWorkdir: m.noWorkdir,
    stratumBias,
    representative: !r1Failed && stratumBias.length === 0,
    savedS: m.savedS,
    remainingDeferS: m.remainingDeferS,
  };
}

/** One source of a form: it fails on any difference, and passes only with `min` calls answered
 *  equal. */
function judged({ verdicts }: Counts, min: number): "pass" | "fail" | "too few calls" {
  if (verdicts.diverged > 0 || verdicts["deferred but wrote"] > 0) return "fail";
  return verdicts["answered equal"] < min ? "too few calls" : "pass";
}

/** 1 when a form fails on its real calls, is not representative, or none but `other`, whose
 *  commands orch.py does not take, passes on them; generated calls never count. */
export function exitCode(forms: ReadonlyMap<string, Form>, min: number): 0 | 1 {
  const real = [...forms].map(([name, form]) => [name, judged(form.real, min)]);
  const passes = real.some(([name, verdict]) => verdict === "pass" && name !== "other");
  const unrepresentative = [...forms.values()].some((form) => !reprOf(form).representative);
  return real.some(([, verdict]) => verdict === "fail") || !passes || unrepresentative ? 1 : 0;
}

/** Where each form's calls that are not reproducible differ, one line per form and source. */
const unsteady = (forms: ReadonlyMap<string, Form>): string[] =>
  [...forms].flatMap(([name, form]) =>
    (["real", "generated"] as const).flatMap((source) => {
      const { verdicts, unsteady: where } = form[source];
      const count = verdicts["not reproducible"];
      return count === 0
        ? []
        : [
            `${name}: ${count} ${source} not reproducible, where Python's two runs differ: ${[...where].sort().join(", ")}`,
          ];
    }),
  );

/** The report's lines: the rule, the engine, the transcripts it could not read, the probes left
 *  out, one line per form, where the calls that are not reproducible differ, and the totals of each
 *  source; after the engine, how the copies ran. */
export function report(
  forms: ReadonlyMap<string, Form>,
  min: number,
  engine: "node" | "native",
  { unreadable, probes }: { readonly unreadable: number; readonly probes: number },
  chain = false,
): string[] {
  const totals = { real: new Map<string, number>(), generated: new Map<string, number>() };
  const pct = (value: number) => `${(value * 100).toFixed(1)}%`;
  const lines = [...forms].map(([name, form]) => {
    const { real, generated, skipped } = form;
    const [ours, theirs] = [judged(real, min), judged(generated, min)];
    const repr = reprOf(form);
    totals.real.set(ours, (totals.real.get(ours) ?? 0) + 1);
    totals.generated.set(theirs, (totals.generated.get(theirs) ?? 0) + 1);
    const verdicts = VERDICTS.map((verdict) => `${real.verdicts[verdict]} ${verdict}`).join(", ");
    const skips = `${skipped.variable} with a variable, ${skipped.pattern} with a pattern, ${skipped.unparsed} unparsed`;
    const bias = repr.stratumBias.length > 0 ? repr.stratumBias.join(",") : "none";
    const status = repr.representative ? "" : "; sample not representative";
    return (
      `${name}: real ${real.distinct} distinct of ${real.total} calls (${verdicts}); skipped ${skips}; ` +
      `generated ${generated.distinct} distinct; real ${ours}, generated ${theirs}; ` +
      `native_observed=${pct(repr.nativeObserved)} native_lower_bound=${pct(repr.nativeLowerBound)} ` +
      `unresolved_var=${repr.unresolvedVar} no_workdir=${repr.noWorkdir} stratum_bias=${bias} ` +
      `saved_s=${repr.savedS.toFixed(1)} remaining_defer_s=${repr.remainingDeferS.toFixed(1)}${status}`
    );
  });
  const defers = [...forms]
    .map(([name, form]) => ({ name, remaining: reprOf(form).remainingDeferS }))
    .filter(({ remaining }) => remaining > 0)
    .sort((a, b) => b.remaining - a.remaining || (a.name < b.name ? -1 : 1));
  const deferLine =
    defers.length === 0
      ? []
      : [
          `remaining defers: ${defers.map(({ name, remaining }) => `${name} remaining_defer_s=${remaining.toFixed(1)}`).join(", ")}`,
        ];
  const sum = (by: Map<string, number>) =>
    ["pass", "fail", "too few calls"].map((verdict) => `${by.get(verdict) ?? 0} ${verdict}`);
  return [
    `twin replay: a form passes with at least ${min} distinct calls answered equal, 0 diverged and 0 deferred but wrote; calls deferred without writing, not reproducible, without a working folder or equal on Python's turn never count toward it; real and generated calls are judged apart`,
    `engine: ${engine}`,
    chain
      ? "copies: chained, so each engine reads what the other wrote: Python runs on the engine's copy on every other call and after each call the engine hands over"
      : "copies: made Python's again after each call",
    `unreadable transcripts: ${unreadable}`,
    `excluded calls: ${probes} of --self-check, the native binary's probe, not an orch.py call`,
    "note: both sides run with AO_NO_DAEMON=1, in their own PID namespace, with only the paths the call names under /tmp and an empty runtime folder, so what needs the daemon or a live lock holder is not compared",
    ...lines,
    ...deferLine,
    ...unsteady(forms),
    `real: ${sum(totals.real).join(", ")}; generated: ${sum(totals.generated).join(", ")}`,
  ];
}
