// The real ports of a round's cross-PR lineage (CRA #1329 P1-1; cases.md "Lineage wiring" LW1-LW6b):
// the v4 store at AO_DAEMON_STATE_STORE, the round's range through review-pack's hermetic git, and
// the clock, then the order the command runs them in. Python writes no lineage: the notice and the
// warning go to `warn` (stderr), so stdout stays Python's, and without a store so does the row.
import { hermeticRange } from "../../review-pack/hermetic-git.ts";
import type { GitContext } from "../../review-pack/hermetic-git.ts";
import { collectMetrics } from "../../review-pack/lineage-section.ts";
import { observeBlobs } from "../../review-pack/observed-blobs.ts";
import { openLineageReader, openStateStore, resolveLineageStart } from "../../state-store/entry.ts";
import { certifyRound, lineageNotice, lineageOff, withoutLineage } from "./lineage-round.ts";
import type { CertifyPorts, LineageStart, LineageWriter } from "./lineage-round.ts";
import { reviewOutcome } from "./outcome.ts";
import type { ReviewOptions, ReviewOutcome } from "./outcome.ts";
import type { Row } from "./projection.ts";
import type { RecordedTurn } from "./record-review.ts";

type Env = Readonly<Record<string, string | undefined>>;

/** LW1: the start the cap step seeds the first round with, and the line that says why there is none. */
export interface Started {
  readonly start?: LineageStart;
  readonly notice?: string;
}

/** The cap step's `lineageStart` hook: the PR's first round asks it once, for its row. */
export type StartHook = (row: Row) => LineageStart | undefined;

export interface RoundLineage {
  readonly start: (row: Row) => Started;
  readonly certify: CertifyPorts;
  /** Prints a line on stderr. */
  readonly warn: (line: string) => void;
}

/**
 * The store for certified blobs, opened for writing once a reader accepts it at the running schema,
 * so a round never creates or migrates it: AO_NO_DAEMON=1, AO_ENGINE=python, no store, and a
 * missing, older, newer or unreadable one refuse.
 */
export const lineageWriter = (statePath: string | undefined, env: Env) => (): LineageWriter => {
  const access = openLineageReader(statePath, env);
  if (!access.ok) return access;
  const { path } = access.store;
  access.store.close();
  return { ok: true, store: openStateStore(path) };
};

/** The production paths of `base...head` at head, as review-pack observes them; undefined when a
 *  changed path is not UTF-8. */
export const rangeObserve =
  (context: GitContext): CertifyPorts["observe"] =>
  (base, head) => {
    const range = hermeticRange(base, head, context);
    const metrics = collectMetrics(range);
    return metrics === undefined ? undefined : observeBlobs(range, metrics.prodFiles);
  };

const given = (value: unknown): value is string => typeof value === "string" && value !== "";
const none = (cause: string): Started => ({ notice: withoutLineage(cause) });

/**
 * LW1, LW2: where the PR's first round starts, read for the row's own `repo` and `ref` (never
 * normalized) over its range's metrics, as review-pack counts them. A review row names no issue, so
 * no linked issue is passed: the closing records the receipt's. It never throws.
 */
export const lineageStart =
  (statePath: string | undefined, env: Env, context: GitContext) =>
  (row: Row): Started => {
    const access = openLineageReader(statePath, env);
    try {
      if (!access.ok) return none(lineageOff(access.reason));
      const { repo, ref, base, head } = row;
      if (!given(repo) || !given(ref) || !given(base) || !given(head))
        return none("the round has no range");
      let metrics;
      try {
        metrics = collectMetrics(hermeticRange(base, head, context));
      } catch {
        return none("the git range failed");
      }
      if (metrics === undefined) return none("a changed path is not UTF-8");
      const { prodFiles, allFiles, effectiveLoc: prodLoc } = metrics;
      const input = { repo, prRef: ref, prodFiles, allFiles, prodLoc, linkedIssues: [] };
      const start = resolveLineageStart(access, input);
      const notice = lineageNotice(start);
      return notice === undefined ? { start } : { start, notice };
    } finally {
      try {
        if (access.ok) access.store.close();
      } catch {
        // A read-only view: nothing to keep.
      }
    }
  };

/** The real ports over `env` (AO_DAEMON_STATE_STORE, AO_NO_DAEMON, AO_ENGINE, git's PATH). */
export const roundLineage =
  (env: Env, nowMs: () => number, warn: (line: string) => void) =>
  (repoDir: string): RoundLineage => {
    const statePath = env.AO_DAEMON_STATE_STORE;
    const git = { cwd: repoDir, env };
    const writer = lineageWriter(statePath, env);
    return {
      start: lineageStart(statePath, env, git),
      certify: { writer, observe: rangeObserve(git), nowMs },
      warn,
    };
  };

export interface LineageRun {
  readonly start: StartHook | undefined;
  readonly after: (
    turn: Extract<RecordedTurn, { kind: "recorded" }>,
    options: ReviewOptions,
  ) => void;
}

/**
 * One round's lineage in order: the start the cap step asks for (LW1), then, after the ledger
 * append, its notice (LW2) and the certification of a clean round (LW4-LW6), each printed once.
 */
export function lineageRun(lineage: RoundLineage | undefined): LineageRun {
  let started: Started = {};
  const start: StartHook | undefined = lineage && ((row) => (started = lineage.start(row)).start);
  const after: LineageRun["after"] = (turn, options) => {
    if (lineage === undefined) return;
    if (started.notice !== undefined) lineage.warn(started.notice);
    const { row, earlier, n, written } = turn;
    const { repo, ref } = row;
    if (typeof repo !== "string" || typeof ref !== "string") return;
    let outcome: ReviewOutcome;
    try {
      outcome = reviewOutcome(row, n, options);
    } catch {
      return; // The report raises it next, as Python's does.
    }
    const rows = [...earlier, row].map((review, index) => [index, review] as const);
    const input = { repo, prRef: ref, row, outcome, replayed: !written, rows };
    const certified = certifyRound(input, lineage.certify);
    if (certified.kind === "warning") lineage.warn(certified.message);
  };
  return { start, after };
}
