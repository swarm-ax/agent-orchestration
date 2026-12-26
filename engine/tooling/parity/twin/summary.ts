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
import type { extract, Reason } from "./calls.ts";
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
  answered: number;
  verdicts: Record<Verdict, number>;
  /** Where the calls that are not reproducible differ. */
  unsteady: Set<Difference["where"]>;
}

export interface Form {
  readonly real: Counts;
  readonly generated: Counts;
  readonly skipped: Record<Reason, number>;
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
  answered: 0,
  verdicts: Object.fromEntries(VERDICTS.map((name) => [name, 0])) as Record<Verdict, number>,
  unsteady: new Set(),
});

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
    const form = forms.get(name) ?? { real: counts(), generated: counts(), skipped };
    forms.set(name, form as Form);
    return form as Form;
  };
  for (const source of ["real", "generated"] as const)
    for (const { argv, count, row } of calls[source]) {
      const side = formAt(argv)[source];
      side.distinct++;
      side.total += count;
      side.verdicts[row.verdict]++;
      if (row.verdict === "answered equal") side.answered += count;
      if (row.verdict === "not reproducible")
        for (const { where } of row.differences) side.unsteady.add(where);
    }
  for (const { argv, count, skip } of calls.skipped)
    if (skip !== undefined) formAt(argv).skipped[skip] += count;
  return new Map([...forms].sort(([a], [b]) => (a < b ? -1 : 1)));
}

/** One source of a form: it fails on any difference, and passes only with `min` calls answered
 *  equal. */
function judged({ verdicts }: Counts, min: number): "pass" | "fail" | "too few calls" {
  if (verdicts.diverged > 0 || verdicts["deferred but wrote"] > 0) return "fail";
  return verdicts["answered equal"] < min ? "too few calls" : "pass";
}

/** 1 when a form fails on its real calls or none but `other`, whose commands orch.py does not take,
 *  passes on them; generated calls never count. */
export function exitCode(forms: ReadonlyMap<string, Form>, min: number): 0 | 1 {
  const real = [...forms].map(([name, form]) => [name, judged(form.real, min)]);
  const passes = real.some(([name, verdict]) => verdict === "pass" && name !== "other");
  return real.some(([, verdict]) => verdict === "fail") || !passes ? 1 : 0;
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
  {
    unreadable,
    excluded,
    mentions,
  }: Pick<ReturnType<typeof extract>, "unreadable" | "excluded" | "mentions">,
  chain = false,
): string[] {
  let replayed = 0;
  let answered = 0;
  let unresolved = 0;
  const totals = { real: new Map<string, number>(), generated: new Map<string, number>() };
  const lines = [...forms].map(([name, { real, generated, skipped }]) => {
    replayed += real.total;
    answered += real.answered;
    unresolved += skipped.variable + skipped.pattern + skipped.unparsed;
    const [ours, theirs] = [judged(real, min), judged(generated, min)];
    totals.real.set(ours, (totals.real.get(ours) ?? 0) + 1);
    totals.generated.set(theirs, (totals.generated.get(theirs) ?? 0) + 1);
    const verdicts = VERDICTS.map((verdict) => `${real.verdicts[verdict]} ${verdict}`).join(", ");
    const skips = `${skipped.variable} with a variable, ${skipped.pattern} with a pattern, ${skipped.unparsed} unparsed`;
    return (
      `${name}: real ${real.distinct} distinct of ${real.total} calls (${verdicts}); unresolved ${skips}; ` +
      `generated ${generated.distinct} distinct; real ${ours}, generated ${theirs}`
    );
  });
  const sum = (by: Map<string, number>) =>
    ["pass", "fail", "too few calls"].map((verdict) => `${by.get(verdict) ?? 0} ${verdict}`);
  const reasons = Object.entries(excluded)
    .map(([reason, count]) => `${count} ${reason}`)
    .join(", ");
  const eligible = replayed + unresolved;
  const ratio = (count: number) =>
    eligible === 0 ? "0.0%" : `${((100 * count) / eligible).toFixed(1)}%`;
  return [
    `twin replay: a form passes with at least ${min} distinct calls answered equal, 0 diverged and 0 deferred but wrote; calls deferred without writing, not reproducible, without a working folder or equal on Python's turn never count toward it; real and generated calls are judged apart`,
    `engine: ${engine}`,
    chain
      ? "copies: chained, so each engine reads what the other wrote: Python runs on the engine's copy on every other call and after each call the engine hands over"
      : "copies: made Python's again after each call",
    `unreadable transcripts: ${unreadable}`,
    `CLI mentions: ${mentions} total; ${replayed} replayed; ${unresolved} unresolved; excluded ${reasons}; representativeness=${ratio(replayed)}; native_lower_bound=${ratio(answered)}`,
    "note: both sides run with AO_NO_DAEMON=1, in their own PID namespace, with only the paths the call names under /tmp and an empty runtime folder, so what needs the daemon or a live lock holder is not compared",
    ...lines,
    ...unsteady(forms),
    `real: ${sum(totals.real).join(", ")}; generated: ${sum(totals.generated).join(", ")}`,
  ];
}
