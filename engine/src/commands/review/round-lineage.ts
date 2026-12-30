// The real ports of a round's cross-PR lineage (CRA #1329 P1-1; cases.md "Lineage wiring" LW1-LW6b):
// the default v4 store or its explicit override, the round's range through review-pack's hermetic git, and
// the clock, then the order the command runs them in. Python writes no lineage: the notice, the
// warning and the redesign close's note go to `warn` (stderr), so stdout stays Python's, and
// without a store so does the row.
import { hermeticRange } from "../../review-pack/hermetic-git.ts";
import type { GitContext } from "../../review-pack/hermetic-git.ts";
import { collectMetrics } from "../../review-pack/lineage-section.ts";
import { observeBlobs } from "../../review-pack/observed-blobs.ts";
import * as ss from "../../state-store/entry.ts";
import type { LineageAccess, NoLineageReason } from "../../state-store/entry.ts";
import { independenceReader } from "./independence.ts";
import { certifyRound, lineageNotice, lineageOff, withoutLineage } from "./lineage-round.ts";
import type { CertifyInput, CertifyPorts, LineageStart, LineageWriter } from "./lineage-round.ts";
import { reviewOutcome } from "./outcome.ts";
import type { ReviewOptions, ReviewOutcome } from "./outcome.ts";
import type { Row } from "./projection.ts";
import type { RecordedTurn } from "./record-review.ts";
import { closeForRedesign, closingRow } from "./redesign-close.ts";
import type { RedesignPorts } from "./redesign-close.ts";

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
  /** The ports of a redesign close (L1). */
  readonly close: RedesignPorts;
  /** Prints a line on stderr. */
  readonly warn: (line: string) => void;
}

/** Why an existing-only open failed, read by class inside a `try`, as the reader reports it. */
function unopened(error: unknown): NoLineageReason {
  try {
    if (!(error instanceof ss.SchemaVersionError)) return "state-store-unavailable";
    return error.found < error.expected ? "state-store-outdated" : "state-store-unsupported";
  } catch {
    return "state-store-unavailable";
  }
}

/**
 * The store for certified blobs, opened once and checked at the running schema on the connection
 * that writes, so a round never creates or migrates it, even when the file is swapped meanwhile:
 * AO_NO_DAEMON=1, AO_ENGINE=python, no store, and a missing, older, newer or unreadable one refuse.
 */
export const lineageWriter = (statePath: string | undefined, env: Env) => (): LineageWriter => {
  const off = ss.lineageAccess(undefined, env);
  if (!off.ok && off.reason !== "no-state-store") return off;
  const refused = (reason: NoLineageReason): LineageWriter => ({
    ok: false,
    reason,
    detail: lineageOff(reason),
  });
  if (!given(statePath)) return refused("no-state-store");
  try {
    return {
      ok: true,
      store: ss.openExistingStore(statePath, { busyTimeoutMs: ss.DEFAULT_LINEAGE_BUSY_TIMEOUT_MS }),
    };
  } catch (error) {
    return refused(unopened(error));
  }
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
 * no linked issue is passed: the closing records the receipt's. It never throws, and a store error
 * is named by its stage, never by its text.
 */
export const lineageStart =
  (
    statePath: string | undefined,
    env: Env,
    context: GitContext,
    openReader: () => LineageAccess = () => ss.openLineageReader(statePath, env),
  ) =>
  (row: Row): Started => {
    let access: LineageAccess | undefined;
    try {
      access = openReader();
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
      const start = ss.resolveLineageStart(access, input);
      const notice = lineageNotice(start);
      return notice === undefined ? { start } : { start, notice };
    } catch {
      return none(lineageOff(access ? "state-store-error" : "state-store-unavailable"));
    } finally {
      try {
        if (access?.ok === true) access.store.close();
      } catch {
        // A read-only view: nothing to keep.
      }
    }
  };

function attempt<T>(open: () => T): T | ss.LineageOpenError {
  try {
    return open();
  } catch (error) {
    return ss.classifyLineageOpenError(error);
  }
}

type TargetKey = "ledgerPath" | "assetsPath" | "storeRoot" | "cwd";
export type RoundLineageTarget = Readonly<Partial<Record<TargetKey, string>>>;

/** The real ports over `env` and optional ledger/assets/storeRoot target (defaulting to lineage.db). */
export const roundLineage =
  (env: Env, nowMs: () => number, warn: (line: string) => void, target?: RoundLineageTarget) =>
  (repoDir: string): RoundLineage => {
    const [git, seen, L] = [{ cwd: repoDir, env }, new Set<string>(), ss.LINEAGE_ACTIONS];

    let lastFail: { cause: string; action: string } | undefined;
    const once = (k: string) => (seen.has(k) ? false : (seen.add(k), true));
    const resolveTarget = () => {
      const r = attempt(() => ss.resolveLineageStorePath({ env, cwd: repoDir, ...target }));
      if (r.kind === "path" && r.warning !== undefined && once(r.warning)) {
        warn(r.warning);
      }
      return r;
    };
    const failStart = (c: string, a: string): Started =>
      once(`${c}\0${a}`) ? { notice: `${withoutLineage(c)}; action: ${a}` } : {};
    const start = (row: Row): Started => {
      if (env.AO_NO_DAEMON === "1") return none(lineageOff("daemon-disabled"));
      const r = resolveTarget();
      if (r.kind === "off") return r.explicit ? {} : none(lineageOff(r.reason));
      if (r.kind !== "path") return failStart(r.cause, r.action);
      const op = attempt(() => ss.openSafeLineageReader(r.path));
      if (op.kind === "missing")
        return r.derived ? {} : failStart("the state store cannot be opened", L.unreadable);
      if (op.kind === "error") return failStart(op.cause, op.action);
      return lineageStart(r.path, env, git, () => ({ ok: true, store: op.store }))(row);
    };
    const off = (r: NoLineageReason) => ({ ok: false as const, reason: r, detail: lineageOff(r) });
    const writer = (): LineageWriter => {
      lastFail = undefined;
      if (env.AO_NO_DAEMON === "1") return off("daemon-disabled");
      const r = resolveTarget();
      if (r.kind === "off") return off(r.reason);
      const op =
        r.kind !== "path"
          ? r
          : attempt(() => ss.openOrCreateLineageStore(r.path, { nowMs: nowMs() }));
      if (op.kind === "ok") return { ok: true, store: op.store };
      lastFail = op;
      const reason = op.kind === "unsafe-dir" ? "unsafe-dir" : op.reason;
      return { ok: false, reason, detail: op.cause };
    };
    const formatWarn = (line: string): void => {
      const isCert = line.startsWith("certified blobs not recorded (");
      if (lastFail && (isCert || line.startsWith("lineage: redesign close not recorded ("))) {
        const { cause, action } = lastFail;
        lastFail = undefined;
        const h = isCert ? "certified blobs not recorded" : "lineage: redesign close not recorded";
        if (once(`${cause}\0${action}`)) warn(`${h} (${cause}); action: ${action}`);
        return;
      }
      const lk = "the state store is locked";
      if (line.includes(`(${lk})`) && !line.includes("action:")) {
        if (once(`${lk}\0${L.locked}`)) warn(`${line}; action: ${L.locked}`);
        return;
      }
      warn(line);
    };
    const metrics = (b: string, h: string) => collectMetrics(hermeticRange(b, h, git));
    const certify: CertifyPorts = { writer, observe: rangeObserve(git), nowMs };
    const close = { writer, metrics, nowMs };
    return { start, certify, close, warn: formatWarn };
  };

/**
 * D4 (A1b): a round's certification judges its identity with the independence reader over the
 * round's ledger, `--catalog` and assets, as the bridge does; without it an identity never certifies.
 */
export function judged(
  lineage: RoundLineage | undefined,
  a: Row,
  round: { readonly path: string; readonly ap: string },
): RoundLineage | undefined {
  if (lineage === undefined) return undefined;
  const independence =
    typeof a.catalog === "string" && a.catalog !== ""
      ? independenceReader({ ledger: round.path, assets: round.ap, catalog: a.catalog })
      : independenceReader({ ledger: round.path, assets: round.ap });
  return { ...lineage, certify: { ...lineage.certify, independence } };
}

export interface LineageRun {
  readonly start: StartHook | undefined;
  readonly after: (
    turn: Extract<RecordedTurn, { kind: "recorded" }>,
    options: ReviewOptions,
  ) => void;
}

/**
 * One round's lineage in order: the start the cap step asks for (LW1), then, after the ledger
 * append, its notice (LW2), the certification of a clean round (LW4-LW6) and, for a closing row,
 * the redesign close (L1), each printed once.
 */
export function lineageRun(lineage: RoundLineage | undefined): LineageRun {
  let started: Started = {};
  const start: StartHook | undefined = lineage && ((row) => (started = lineage.start(row)).start);
  const after: LineageRun["after"] = (turn, options) => {
    if (lineage === undefined) return;
    if (started.notice !== undefined) lineage.warn(started.notice);
    const { row, earlier, n, repeated } = turn;
    const { repo, ref } = row;
    if (typeof repo !== "string" || typeof ref !== "string") return;
    let outcome: ReviewOutcome;
    try {
      outcome = reviewOutcome(row, n, options);
    } catch {
      return; // The report raises it next, as Python's does.
    }
    const rows = [...earlier, row].map((review, index): readonly [unknown, Row] => [index, review]);
    // A recorded run ID never certifies again: its amend writes the earlier row's range (r1 F1).
    const input: CertifyInput = {
      repo,
      prRef: ref,
      row,
      outcome,
      replayed: repeated,
      rows,
      options,
    };
    const certified = certifyRound(input, lineage.certify);
    if (certified.kind === "warning") lineage.warn(certified.message);
    // A replayed closing closes again: a stored closing at the same head writes nothing.
    if (!closingRow(row)) return;
    const closing = { repo, prRef: ref, row, rows: [...earlier, row] };
    const note = closeForRedesign(closing, lineage.close);
    if (note !== undefined) lineage.warn(note);
  };
  return { start, after };
}
