// Single-plan tick review history evaluation (`_tick_review_state` and review/cap conditions in
// `orch_tick.py`, plus `_review_cap_actions` from `orch_protocol_advisories.py`).
import { join, resolve } from "node:path";

import { isWholeDecimal, preference } from "../../core/assets.ts";
import { cleanRef } from "../../projection/clean-ref.ts";
import { shellQuote, shown } from "../../supervision/text.ts";
import { aliasRepo, repoAliases } from "../landing/identity.ts";
import * as rev from "../review/entry.ts";
import { entryRole, ledgerRefKey, parsePme } from "../review/ledger-fields.ts";
import { readAssetsFile } from "../review/node-round-helpers.ts";
import { checkoutRoot } from "../selection/io.ts";
import type { Thread } from "./tick-single-inputs.ts";

type ReviewState = {
  readonly crossings: ReadonlyArray<readonly [string, string]>;
  readonly advisories: ReadonlyArray<readonly [string, string]>;
};

export type ReviewInput = {
  readonly cwd: string;
  readonly assetsPath: string;
  readonly env: NodeJS.ProcessEnv | undefined;
  readonly assetsFlag: string | true | undefined;
  readonly ledgerDir: string;
  readonly repo: string;
  readonly threads: readonly Thread[];
};

const EMPTY_REVIEW: ReviewState = { crossings: [], advisories: [] };

type RoundEntry = {
  readonly pos: number;
  readonly row: rev.Row;
};

type Selection = {
  readonly row: rev.Row;
  readonly rung: string;
};

type FindingTotal = {
  readonly count: number;
  readonly run: string;
  readonly ref: string;
};

type Bucket = {
  rounds: Map<string | number, RoundEntry>;
  decision: rev.Row;
  selections: Map<string, Selection>;
  escalation: number;
};

const ESCALATE_HINTS: ReadonlyArray<readonly [string, string]> = [
  ["CURRENT_RUNG", "provider:model@effort for the implementer"],
  ["TASK_COMPLEXITY", "task complexity"],
  ["TASK_RISK", "task risk"],
  ["AVAILABLE_MODELS", "current provider:model discovery"],
];

const nonEmpty = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;

function selectionRung(row: rev.Row): string | undefined {
  const rung = nonEmpty(row.effective) ?? nonEmpty(row.requested);
  if (rung !== undefined) return rung;
  return typeof row.provider === "string" &&
    typeof row.model === "string" &&
    typeof row.effort === "string"
    ? `${row.provider}:${row.model}@${row.effort}`
    : undefined;
}

function rememberSelection(selections: Map<string, Selection>, row: rev.Row): void {
  const rung = selectionRung(row);
  if (rung === undefined) return;
  const parts = parsePme(rung);
  if (parts === undefined) return;
  selections.set(parts[1], { row, rung });
  if (typeof row.model === "string") selections.set(row.model, { row, rung });
}

function blockingCount(row: rev.Row): number {
  const counts = row.finding_classes;
  if (!rev.isMap(counts)) return 0;
  let total = 0;
  for (const kind of rev.REVIEW_BLOCKING_CLASSES) {
    const value = counts[kind];
    if (typeof value === "number" && Number.isInteger(value) && value > 0) total += value;
  }
  return total;
}

function findingsThreshold(assets: Parameters<typeof preference>[0]): number {
  const escalation = preference(assets, "escalation");
  const limit: unknown =
    escalation instanceof Map && !isWholeDecimal(escalation, "findings")
      ? escalation.get("findings")
      : undefined;
  return typeof limit === "number" && Number.isInteger(limit) && limit >= 1 ? limit : 3;
}

function escalateCommand(
  assetsFlag: string | true | undefined,
  ref: string,
  repo: string,
  ledger: string,
  total: number,
  pick: Selection | undefined,
): string {
  const selected = pick?.row ?? {};
  const words = [
    "orch.py",
    "escalate",
    "--role",
    "implementer",
    "--ref",
    ref,
    "--current",
    pick?.rung ?? "$CURRENT_RUNG",
    "--cause",
    "findings",
    "--findings",
    String(total),
    "--complexity",
    nonEmpty(selected.complexity) ?? "$TASK_COMPLEXITY",
    "--risk",
    nonEmpty(selected.risk) ?? "$TASK_RISK",
    "--available",
    "$AVAILABLE_MODELS",
    "--repo-name",
    repo,
    "--ledger",
    ledger,
  ];
  if (typeof assetsFlag === "string") words.push("--assets", assetsFlag);
  let cmd = words.map(shellQuote).join(" ");
  for (const [name, hint] of ESCALATE_HINTS)
    cmd = cmd.replaceAll(`'$${name}'`, `"\${${name}:?set ${hint}}"`);
  return cmd;
}

const RANGE_DIFF_KEYS = ["scope", "old_base", "old_head"] as const;

function hasRangeDiff(row: rev.Row): boolean {
  return RANGE_DIFF_KEYS.some((key) => Object.hasOwn(row, key));
}

function unresolvedReviews(
  reviews: ReadonlyArray<readonly [number, rev.Row]>,
): Array<readonly [number, rev.Row]> {
  const resolved = new Set<unknown>();
  for (const [, row] of reviews) {
    if (hasRangeDiff(row) && !rev.truthy(row.delta_from)) continue;
    if (!Array.isArray(row.resolves)) continue;
    for (const run of row.resolves) resolved.add(run);
  }
  return reviews.filter(([, row]) => !resolved.has(rev.runKey(row.run_id)));
}

function tupleKey(repo: string, refKey: string): string {
  return `('` + repo.replaceAll("'", "\\'") + `', '` + refKey.replaceAll("'", "\\'") + `')`;
}

function capCommand(
  assetsFlag: string | true | undefined,
  ref: string,
  repo: string,
  ledger: string,
): string {
  const words = ["orch.py", "review-round", "--cap", "--ref", ref, "--repo-name", repo];
  words.push("--ledger", ledger);
  if (typeof assetsFlag === "string") words.push("--assets", assetsFlag);
  return words.map(shellQuote).join(" ");
}

function redesignCommand(
  assetsFlag: string | true | undefined,
  ref: string,
  run: string,
  repo: string,
  ledger: string,
): string {
  const words = [
    "orch.py",
    "log",
    "--event",
    "friction",
    "--ref",
    ref,
    "--run-id",
    run,
    "--repo",
    repo,
    "--ledger",
    ledger,
  ];
  if (typeof assetsFlag === "string") words.push("--assets", assetsFlag);
  const note =
    `${shellQuote("redesign: ")}` +
    '"${REDESIGN_REF_OR_SCOPE_CUT:?set the issue ref or scope cut}"';
  return `${words.map(shellQuote).join(" ")} --note ${note}`;
}

function toReviewOptions(
  input: ReviewInput,
  assetsFile: ReturnType<typeof readAssetsFile>,
): rev.ReviewOptions {
  const vars = input.env ?? process.env;
  const policy = rev.reviewOptions(
    assetsFile,
    rev.projectOptions(checkoutRoot(input.cwd, vars), false),
  );
  return {
    max_rounds: policy.max_rounds,
    stop_on_regression: policy.stop_on_regression,
    after_cap_blocking: policy.after_cap_blocking,
    block_followups_before_cap: policy.block_followups_before_cap === true,
    round_counting: policy.round_counting ?? "patch",
    block_other_in_delta: policy.block_other_in_delta,
  };
}

function collectBuckets(
  ledger: string,
  aliases: ReturnType<typeof repoAliases>,
  aliasedRepo: string,
): { buckets: Map<string, Bucket>; keys: string[]; redesigns: Set<string> } {
  const buckets = new Map<string, Bucket>();
  const roundKeys = new Set<string>();
  const decisionKeys = new Set<string>();
  const redesigns = new Set<string>();
  const getBucket = (refKey: string): Bucket => {
    const existing = buckets.get(refKey);
    if (existing !== undefined) return existing;
    const created: Bucket = {
      rounds: new Map<string | number, RoundEntry>(),
      decision: {},
      selections: new Map<string, Selection>(),
      escalation: -1,
    };
    buckets.set(refKey, created);
    return created;
  };
  const read = {
    events: ["review-round", "review-cap", "select", "escalate", "friction"],
    strict: false,
    refuseMark: true,
  };
  for (const [pos, raw] of rev.reviewEntries(ledger, read)) {
    const event = raw.get("event");
    if (aliasRepo(raw.get("repo"), aliases) !== aliasedRepo) continue;
    const refRaw = ledgerRefKey(raw.get("ref"));
    if (refRaw === null) continue;
    const refKey = rev.capRefKey(refRaw);
    if (refKey === undefined) continue;
    if (event === "friction") {
      const run = raw.get("run_id");
      const note = raw.get("note");
      if (
        typeof run === "string" &&
        typeof note === "string" &&
        note.startsWith("redesign: ") &&
        note.slice(10).trim() !== ""
      )
        redesigns.add(`${refKey}\0${run}`);
      continue;
    }
    const row = rev.reviewRow(raw, { allowFloat: true });
    const bucket = getBucket(refKey);
    if (event === "review-cap") {
      bucket.decision = row;
      decisionKeys.add(refKey);
      continue;
    }
    if (event === "select" || event === "escalate") {
      if (entryRole(row) !== "implementer") continue;
      if (event === "escalate") bucket.escalation = pos;
      else rememberSelection(bucket.selections, row);
      continue;
    }
    const run = row.run_id;
    const id = typeof run === "string" && rev.runKey(run) !== undefined ? run : pos;
    bucket.rounds.set(id, { pos: bucket.rounds.get(id)?.pos ?? pos, row });
    roundKeys.add(refKey);
  }
  return { buckets, keys: [...new Set([...roundKeys, ...decisionKeys])], redesigns };
}

function collectThreadCrossings(
  threads: readonly Thread[],
  buckets: Map<string, Bucket>,
  options: rev.ReviewOptions,
): { crossings: Array<readonly [string, string]>; seenOverrun: Set<string> } {
  const crossings: Array<readonly [string, string]> = [];
  const seenOverrun = new Set<string>();
  const seenKeys = new Set<string>();
  for (const thread of threads) {
    const refKey = rev.capRefKey(thread.ref);
    if (refKey === undefined) continue;
    const bucket = buckets.get(refKey);
    if (bucket === undefined) continue;
    const rows = Array.from(bucket.rounds.values(), (entry) => entry.row);
    if (rows.length === 0) continue;
    const counts = rev.numberedRounds(rows, { round_counting: options.round_counting });
    const numbered = rows.map((row, index) => [counts[index] ?? 0, row] as const);
    const ordinary = counts.at(-1) ?? 0;
    const last = rows.at(-1);
    const reviews =
      last !== undefined && rev.truthy(last.base)
        ? unresolvedReviews(
            numbered.filter(([, row]) => row.base === last.base && row.head === last.head),
          )
        : numbered.slice(-1);
    const overrunKey = `review-overrun:${refKey}`;
    if (ordinary > options.max_rounds) {
      seenOverrun.add(overrunKey);
      if (!seenKeys.has(overrunKey)) {
        seenKeys.add(overrunKey);
        crossings.push([
          overrunKey,
          `${refKey}: ${ordinary} review rounds exceed cap ${options.max_rounds}`,
        ]);
      }
      continue;
    }
    if (reviews.some(([round, row]) => rev.reviewOutcome(row, round, options) === "redesign")) {
      const reviewKey = `review:${thread.id}`;
      if (!seenKeys.has(reviewKey)) {
        seenKeys.add(reviewKey);
        const label = shown(cleanRef(thread.id) ?? thread.id, 50);
        crossings.push([
          reviewKey,
          `${label}: ${ordinary} review rounds require redesign (cap ${options.max_rounds})`,
        ]);
      }
    }
  }
  return { crossings, seenOverrun };
}

function ordinaryAdvisories(
  refKey: string,
  bucket: Bucket,
  entries: ReadonlyArray<readonly [string | number, RoundEntry]>,
  counts: readonly number[],
  redesigns: ReadonlySet<string>,
  options: rev.ReviewOptions,
  threshold: number,
  aliasedRepo: string,
  assetsFlag: string | true | undefined,
  ledger: string,
  keyText: string,
): Array<readonly [string, string]> {
  const out: Array<readonly [string, string]> = [];
  const totals = new Map<string, FindingTotal>();
  for (const [index, [run, { pos, row }]] of entries.entries()) {
    if (typeof run !== "string") continue;
    const round = counts[index] ?? 0;
    const label = typeof row.ref === "string" ? row.ref : refKey;
    if (
      rev.reviewOutcome(row, round, options) === "redesign" &&
      !redesigns.has(`${refKey}\0${rev.runKey(run) ?? ""}`)
    ) {
      const cmd = redesignCommand(assetsFlag, label, run, aliasedRepo, ledger);
      out.push([
        `redesign:${keyText}:${run}`,
        `redesign ${run}: record the issue ref or scope cut; run: ${cmd}`,
      ]);
    }
    const impl = row.implementer;
    const count = blockingCount(row);
    if (pos > bucket.escalation && typeof impl === "string" && impl !== "" && count > 0) {
      const total = (totals.get(impl)?.count ?? 0) + count;
      totals.set(impl, { count: total, run, ref: label });
    }
  }
  for (const [impl, { count, run, ref }] of Array.from(totals)) {
    if (count < threshold) continue;
    const cmd = escalateCommand(
      assetsFlag,
      ref,
      aliasedRepo,
      ledger,
      count,
      bucket.selections.get(impl),
    );
    out.push([`escalate:${keyText}:${run}`, `${run} for ${ref}; run: ${cmd}`]);
  }
  return out;
}

function evaluateBuckets(
  buckets: Map<string, Bucket>,
  keys: readonly string[],
  targets: ReadonlySet<string>,
  redesigns: ReadonlySet<string>,
  options: rev.ReviewOptions,
  threshold: number,
  aliasedRepo: string,
  assetsFlag: string | true | undefined,
  ledger: string,
  seenOverrun: Set<string>,
): {
  crossings: Array<readonly [string, string]>;
  advisories: Array<readonly [string, string]>;
} {
  const crossings: Array<readonly [string, string]> = [];
  const advisories: Array<readonly [string, string]> = [];
  for (const refKey of keys) {
    const bucket = buckets.get(refKey);
    if (bucket === undefined) continue;
    const entries = Array.from(bucket.rounds.entries());
    const rows = entries.map(([, entry]) => entry.row);
    const counts = rev.numberedRounds(rows, { round_counting: options.round_counting });
    const ordinary = counts.at(-1) ?? 0;
    const workerRun = rev.runKey(bucket.decision.worker_run);
    const finalCap = (workerRun === undefined ? undefined : bucket.rounds.get(workerRun))?.row
      .cap_decision;
    const said = rev.truthy(finalCap) ? finalCap : bucket.decision.decision;
    const outcome = typeof said === "string" ? said : "";
    const latest = rows.at(-1) ?? {};
    if (ordinary > options.max_rounds && !seenOverrun.has(`review-overrun:${refKey}`)) {
      const key = `review-overrun:${refKey}`;
      seenOverrun.add(key);
      crossings.push([
        key,
        `${refKey}: ${ordinary} review rounds exceed cap ${options.max_rounds}`,
      ]);
    }
    const latestOutcome = rev.reviewOutcome(latest, ordinary, options);
    const keyText = tupleKey(aliasedRepo, refKey);
    const needsCap =
      outcome !== "" ||
      (ordinary >= options.max_rounds &&
        latestOutcome !== "clean" &&
        latestOutcome !== "nonblocking");
    if (needsCap) {
      const status = outcome === "" ? "decision needed" : outcome;
      const label = typeof latest.ref === "string" ? latest.ref : refKey;
      const cmd = capCommand(assetsFlag, label, aliasedRepo, ledger);
      advisories.push([
        `review-cap:${keyText}:${status}`,
        `${refKey}: review cap ${status}; run ${cmd}`,
      ]);
    }
    const governed = outcome !== "" || ordinary >= options.max_rounds;
    if (!governed && targets.has(refKey))
      advisories.push(
        ...ordinaryAdvisories(
          refKey,
          bucket,
          entries,
          counts,
          redesigns,
          options,
          threshold,
          aliasedRepo,
          assetsFlag,
          ledger,
          keyText,
        ),
      );
  }
  return { crossings, advisories };
}

/**
 * Evaluate `review-round`, `review-cap`, `select`, `escalate`, and `friction` history for `repo`
 * and the open snapshot `threads`.
 */
export function readReviewState(input: ReviewInput): ReviewState {
  const assetsFile = readAssetsFile(resolve(input.cwd, input.assetsPath), true);
  const aliases = repoAliases(assetsFile.map);
  const aliasedRepo = aliasRepo(input.repo, aliases) ?? input.repo;
  const ledger = join(input.ledgerDir, "ledger.jsonl");
  const { buckets, keys, redesigns } = collectBuckets(ledger, aliases, aliasedRepo);
  if (keys.length === 0) return EMPTY_REVIEW;
  const options = toReviewOptions(input, assetsFile);
  const threshold = findingsThreshold(assetsFile.map);
  const targets = new Set<string>();
  for (const thread of input.threads) {
    const refRaw = ledgerRefKey(thread.ref);
    if (refRaw === null) continue;
    const refKey = rev.capRefKey(refRaw);
    if (refKey !== undefined) targets.add(refKey);
  }
  const threadResult = collectThreadCrossings(input.threads, buckets, options);
  const bucketResult = evaluateBuckets(
    buckets,
    keys,
    targets,
    redesigns,
    options,
    threshold,
    aliasedRepo,
    input.assetsFlag,
    ledger,
    threadResult.seenOverrun,
  );
  return {
    crossings: [...threadResult.crossings, ...bucketResult.crossings],
    advisories: bucketResult.advisories,
  };
}
