import process from "node:process";
import { parseArgs } from "node:util";

import { readRecords, recordedDeferReason } from "../../src/slice-router/record.ts";
import { PORTED_COMMANDS } from "../../src/slice-router/router.ts";
import { gitAt } from "./git.ts";

const VERSION = /^v\d+\.\d+\.\d+$/u;
const COMMANDS = new Set(PORTED_COMMANDS);
const BUCKETS = new Set(["other", "handler failed", "Node 26 unavailable", "catalog-unreadable"]);
const UNAVAILABLE = "insufficient sample: native coverage unavailable";

type Counts = { native: number; total: number; reasons: Map<string, number> };
type Pair = [string, string];
type Row = ReturnType<typeof readRecords>["records"][number];

const empty = (): Counts => ({ native: 0, total: 0, reasons: new Map() });

function releases(ref: string): Pair {
  const git = gitAt(process.cwd());
  const describe = (commit: string) =>
    git(
      [
        "describe",
        "--first-parent",
        "--tags",
        "--abbrev=0",
        "--match",
        "v[0-9]*.[0-9]*.[0-9]*",
        "--",
        commit,
      ],
      { timeout: 5_000 },
    ).trim();
  const current = describe(ref);
  if (!VERSION.test(current)) throw new Error(UNAVAILABLE);
  return [describe(`refs/tags/${current}^1`), current];
}

function options() {
  const { values } = parseArgs({
    options: {
      ref: { type: "string" },
      from: { type: "string" },
      to: { type: "string" },
      "drop-pp": { type: "string" },
      "min-calls": { type: "string" },
    },
  });
  const drop = Number(values["drop-pp"] ?? process.env.AO_NATIVE_COVERAGE_DROP_PP ?? "20");
  const minimum = Number(values["min-calls"] ?? process.env.AO_NATIVE_COVERAGE_MIN_CALLS ?? "20");
  if (
    !Number.isInteger(drop) ||
    drop < 0 ||
    drop > 100 ||
    !Number.isSafeInteger(minimum) ||
    minimum < 1
  )
    throw new Error(UNAVAILABLE);
  const { from, to } = values;
  const versions =
    from === undefined && to === undefined ? releases(values.ref ?? "HEAD") : [from, to];
  const [previous, current] = versions;
  if (
    previous === undefined ||
    current === undefined ||
    !VERSION.test(previous) ||
    !VERSION.test(current) ||
    previous === current
  )
    throw new Error(UNAVAILABLE);
  return { versions: [previous, current] satisfies Pair, drop, minimum };
}

function tally(counts: Counts, row: Row): void {
  if (typeof row.defer === "string") {
    counts.total++;
    if (BUCKETS.has(row.defer) || recordedDeferReason(row.defer) === row.defer)
      counts.reasons.set(row.defer, (counts.reasons.get(row.defer) ?? 0) + 1);
  } else if (Number.isInteger(row.exit)) {
    counts.total++;
    if (row.shadow === undefined || row.shadow === "paused" || row.shadow === "sampled-out")
      counts.native++;
  }
}

function column(version: string, counts: Counts): string {
  const reasons = [...counts.reasons.keys()]
    .sort()
    .map((reason) => `${JSON.stringify(reason)}=${counts.reasons.get(reason)}`);
  return `${version} ${counts.native}/${counts.total}${reasons.length === 0 ? "" : ` (${reasons.join(", ")})`}`;
}

function coverage({ versions, drop, minimum }: ReturnType<typeof options>): string[] {
  const [previous, current] = versions;
  const commands = new Map<string, [Counts, Counts]>();
  for (const row of readRecords(process.env).records) {
    if (typeof row.skill_version !== "string" || !COMMANDS.has(row.command)) continue;
    const index = versions.indexOf(`v${row.skill_version}`);
    if (index !== 0 && index !== 1) continue;
    const pair = commands.get(row.command) ?? [empty(), empty()];
    tally(pair[index], row);
    commands.set(row.command, pair);
  }
  const lines = [...commands.keys()].sort().flatMap((command) => {
    const pair = commands.get(command);
    if (pair === undefined) return [];
    const [before, after] = pair;
    const insufficient = before.total < minimum || after.total < minimum;
    const difference = 100 * (before.native * after.total - after.native * before.total);
    const warning = difference > drop * before.total * after.total;
    const prefix = insufficient ? "insufficient sample: " : warning ? "warning: " : "";
    return [`${prefix}${command} ${column(previous, before)} -> ${column(current, after)}`];
  });
  return lines.length > 0 ? lines : [`insufficient sample: ${previous} 0/0 -> ${current} 0/0`];
}

try {
  process.stdout.write(coverage(options()).join("\n") + "\n");
} catch {
  process.stdout.write(UNAVAILABLE + "\n");
}
