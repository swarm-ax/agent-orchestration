// The review-round command: review_round_cmd and _review_round (orch_review_rounds.py) from the
// checkout's compatibility hold to _finish_recording. The checks before the ledger, the round policy,
// the row, the retry commands and the error reports are ported; the checkout policy, the target, the
// reviewed range, git, the identity router, the gate, the recorded turn and the report run through
// ports. Every deferred rule runs before the turn is recorded, so a defer never follows a written
// row, and the round's lines wait until the store can no longer defer, right before its first byte:
// a round that defers prints nothing. A row with unexecuted items holds for its required
// verification, its action rendered before the write. Cross-PR lineage (TypeScript only) starts the
// first round in the cap step and certifies a clean round after the append. Not wired into cli.ts:
// the Python command stays authoritative.
import { repoAliases, type Aliases } from "../landing/identity.ts";
import { truthy, type Row } from "./projection.ts";
import type { RecordedTurn, RecordInput } from "./record-review.ts";
import { capCommand, type Finish } from "./report-round.ts";
import { Defer, direct, expandUser, held, isAscii, type Held, type Out } from "./report-text.ts";
import {
  finishAndLand,
  preLedger,
  selectedRound,
  type LandCheckRun,
  type LandPrecheck,
  type SelectionReads,
} from "./review-cli.ts";
import {
  escalationThreshold,
  recordFailure,
  roundPolicy,
  roundRow,
  type PolicyPorts,
  type RoundAssets,
  type RoundTarget,
} from "./round-inputs.ts";
import { judged, lineageRun, type RoundLineage, type StartHook } from "./round-lineage.ts";
import { need } from "./values.ts";
import { VERIFICATION, verificationAction } from "./verification-hold.ts";

/** `SkillVersionHold`: the target policy needs a newer skill than this installation. */
export class SkillVersionHold extends Error {}

/** What `decide(core, a, root, repo, ref, path, assets, options, now, receipt_fields)` reads, and the
 * round's held output: its `commit` passes the lines on before the cap's ledger row. */
export type CapTurn = Readonly<Record<"root" | "repo" | "ref" | "path" | "now", string>> & {
  readonly a: Row;
  readonly assets: RoundAssets;
  readonly options: Row;
  readonly out: Held;
};

/** `_review_fix_command(a, repo_dir, repo, ref, base, head, delta=, rebase=, resolves=)`. */
export interface FixSpec {
  readonly repoDir: string;
  readonly repo: string;
  readonly ref: string;
  readonly base: unknown;
  readonly head: unknown;
  readonly delta: unknown;
  readonly rebase: readonly [unknown, unknown] | null;
  readonly resolves: readonly string[];
}

/** `retry(review, runs)` and `retry(review, (), fix=True)`. */
export interface Retries {
  readonly retry: (review: Row, runs: readonly string[]) => string;
  readonly fixRetry: (row: Row) => string;
}

/** What `_record_review` reads besides its row: the checkout, the assets and the retry command. */
export interface RecordContext {
  readonly repoDir: string;
  readonly assets: RoundAssets;
  readonly retry: Retries["retry"];
  /** LW1: the cap step's hook for the PR's first round. */
  readonly lineageStart?: StartHook;
}

/** `_finish_recording(...)`'s arguments; the port reads the identity bundle itself. */
export type Finishing = Omit<Finish, "bundle"> & { readonly path: string };

export interface RoundPorts<Gate> extends PolicyPorts {
  readonly print: (line: string) => void;
  /** HOME, for `os.path.expanduser`. */
  readonly home: string | undefined;
  readonly isDir: (path: string) => boolean;
  readonly defaultRepoDir: () => string;
  /** `report_compatibility(root, gate=True)`: it prints its warnings to `print`; the hold, else undefined. */
  readonly compatibility: (root: string, print: Print) => string | undefined;
  readonly defaultAssets: () => string;
  readonly assets: (path: string) => RoundAssets;
  readonly target: (root: string, assets: RoundAssets, print?: Print) => RoundTarget | undefined;
  /** `reviewed_range(a, repo_dir, ...)` with the target's tip: `checkoutRange` in production. */
  readonly range: (repoDir: string, a: Row, tip: string | undefined, print: Print) => Row;
  /** `core._log_repo(a, aliases, repo_dir)`. */
  readonly logRepo: (root: string, assets: RoundAssets) => string | undefined;
  readonly defaultLedger: (assetsPath: string) => string;
  /** The identity router's `admission_hold(repo=, path=, reader="review-round")`. */
  readonly admissionHold: (repo: string, path: string) => string | undefined;
  /** `get_now(--now).isoformat(timespec="seconds")`. */
  readonly now: () => string;
  /** `core._Gate(a, "review-round", a.ref, assets=, repo=, now=)`. */
  readonly gate: (repo: string, now: string) => Gate;
  /** `gate.hold(reason)` with the gate's inputs unset: it records the hold; the round prints its action. */
  readonly hold: (gate: Gate, reason: string) => void;
  /** `core._review_checkout_ref(repo_dir, a.ref)`. */
  readonly checkoutRef: (root: string, ref: string) => string;
  readonly fixCommand: (spec: FixSpec) => string;
  /** `_record_review(...)`; it raises what the command reports. */
  readonly record: (input: RecordInput, context: RecordContext) => RecordedTurn;
  /** Whether `_store_imported_report` could act on this host: where it could, the round is Python's. */
  readonly reportStore?: (assets: RoundAssets) => boolean;
  /** `_finish_recording(...)`, plus optional `--land` gate reason, precheck, and in-process `land-check`. */
  readonly finish: (input: Finishing, gate: Gate, retries: Retries, out: Out) => number;
  readonly gateLastReason?: (gate: Gate) => string | undefined;
  readonly precheckLand?: (ctx: LandPrecheck) => void;
  readonly landCheck?: (args: Record<string, unknown>, print: Print) => LandCheckRun;
  /** Cross-PR lineage for the round's checkout; without it the round is Python's. */
  readonly lineage?: (repoDir: string) => RoundLineage;
  /** `decide(...)` for `--cap`, else `_inspect_review`'s `--close-and-redesign`; without it they defer. */
  readonly cap?: (turn: CapTurn) => number;
  readonly selection?: SelectionReads;
}

type Print = (line: string) => void;

const action = (ports: { print: Print }, rc: number, text: string): number => {
  ports.print("action: " + text);
  return rc;
};
const text = (a: Row, name: string): string => {
  const value = a[name];
  if (typeof value !== "string") throw new Defer(`--${name} is not a string`);
  return value;
};
/** `_opt_str(a, name) or default`: a nonempty string, else undefined. */
const named = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;
const optional = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;

/** The `retry` closure `_review_round` hands to the recorded turn and the report. */
function retries<G>(ports: RoundPorts<G>, repoDir: string, repo: string, ref: string): Retries {
  const command = (review: Row, runs: readonly string[], fix: boolean): string => {
    const ranged = !fix && review.scope === "range-diff" && truthy(review.delta_from);
    const rebase = ranged ? ([need(review, "old_base"), need(review, "old_head")] as const) : null;
    const [base, head] = [review.base ?? null, fix ? null : (review.head ?? null)];
    const delta = (fix ? review.head : review.delta_from) ?? null;
    return ports.fixCommand({ repoDir, repo, ref, base, head, delta, rebase, resolves: runs });
  };
  return {
    retry: (review, runs) => command(review, runs, false),
    fixRetry: (review) => command(review, [], true),
  };
}

interface Round {
  readonly repo: string;
  readonly repoDir: string;
  /** `_opt_str(a, "assets") or def_assets()`. */
  readonly ap: string;
  readonly assets: RoundAssets;
  readonly aliases: Aliases;
  readonly target: RoundTarget | undefined;
  readonly path: string;
}

export const inspectsTarget = (a: Row): boolean =>
  !truthy(a.cap) && (truthy(a.base) || truthy(a.brief));

/** `_review_round` up to its ledger snapshot: the round's checkout, or the exit code it printed. */
function opening<G>(a: Row, ports: RoundPorts<G>): Round | number {
  const seen: {
    assets?: RoundAssets;
    aliases?: Aliases;
    target?: RoundTarget | undefined;
    path?: string;
  } = {};
  const ap = named(a.assets) ?? ports.defaultAssets();
  const assets = (): RoundAssets => {
    if (seen.assets === undefined) throw new Defer("the assets were not read");
    return seen.assets;
  };
  const pre = preLedger(a, {
    readAssets: () => {
      seen.assets = ports.assets(ap);
      seen.aliases = repoAliases(seen.assets.map);
    },
    home: ports.home,
    isDir: ports.isDir,
    defaultRepoDir: ports.defaultRepoDir,
    skillHold: (repoDir) => {
      seen.target = inspectsTarget(a) ? ports.target(repoDir, assets(), ports.print) : undefined;
      return seen.target?.skillHold;
    },
    logRepo: (repoDir) => ports.logRepo(repoDir, assets()),
    admissionHold: (repo) => {
      seen.path = named(a.ledger) ?? ports.defaultLedger(ap);
      return ports.admissionHold(repo, seen.path);
    },
  });
  if (pre.kind === "exit") {
    for (const line of pre.lines) ports.print(line);
    return pre.rc;
  }
  const { aliases = new Map(), target, path = "" } = seen;
  return { repo: pre.repo, repoDir: pre.repoDir, ap, assets: assets(), aliases, target, path };
}

/**
 * `_review_range`'s range, then `promote`: a known target tip's High risk rules may raise a ranged
 * row's risk, which defers. The range prints to the round's held output, so the defer drops its lines.
 */
function rowRange<G>(a: Row, round: Round, ports: RoundPorts<G>): () => Row {
  const tip = round.target?.tip;
  return () => {
    const fields = ports.range(round.repoDir, a, tip, ports.print);
    const { base, head } = fields;
    if (
      truthy(tip) &&
      truthy(base) &&
      truthy(head) &&
      round.target?.mayPromote?.(String(base), String(head)) !== false
    )
      throw new Defer("promote reads the target's High risk rules");
    return fields;
  };
}

function precheckLandTurn<G>(a: Row, round: Round, ref: string, record: Row, ports: RoundPorts<G>) {
  if (a.land !== true) return;
  if (ports.landCheck === undefined) throw new Defer("--land is not ported");
  const { path, repoDir, assets } = round;
  if (!truthy(record.dirty) && !truthy(record.unexecuted))
    ports.precheckLand?.({ a, path, repoDir, ref, record, assets: assets.map });
}

/** `_review_round` from its options to the recorded turn, inside its `try`. */
function recordTurn<G>(
  a: Row,
  round: Round,
  now: string,
  ports: RoundPorts<G>,
  out: Held,
  start?: StartHook,
) {
  const { repo, repoDir, assets, aliases, target, path } = round;
  const options = roundPolicy(a, target, repoDir, repo, assets, ports);
  const selfLimit = options.max_self_passes;
  if (typeof selfLimit !== "number") throw new Defer("max_self_passes is not a number");
  const ref = ports.checkoutRef(repoDir, text(a, "ref"));
  if (truthy(a.cap) || truthy(a.close_and_redesign)) {
    if (ports.cap === undefined) throw new Defer("the cap step is not wired");
    return ports.cap({ a, root: repoDir, repo, ref, path, assets, options, now, out });
  }
  if (["text_only", "brief"].some((name) => truthy(a[name])))
    throw new Defer("the review inspection is not ported");
  const identity = {
    repoDir,
    ap: round.ap,
    assets: () => ports.assets(round.ap).map,
    fixCommand: (base: unknown, head: unknown) =>
      ports.fixCommand({ repoDir, repo, ref, base, head, delta: null, rebase: null, resolves: [] }),
  };
  const range = rowRange(a, round, ports);
  const built = roundRow(a, repo, ref, ports.home, ports.print, range, identity);
  if (built.kind === "invalid") {
    if (built.example !== undefined)
      ports.print(
        `Corrected headers (example counts; use actual counts):\n${built.example[0]}\n${built.example[1]}`,
      );
    return action(ports, 1, built.message);
  }
  precheckLandTurn(a, round, ref, built.row, ports);
  if (truthy(a.from_report) && ports.reportStore?.(assets) !== false)
    throw new Defer("the imported report store runs after the write");
  const threshold = escalationThreshold(assets);
  const retry = retries(ports, repoDir, repo, ref);
  const rebaseFrom = optional(a.rebase_from);
  const mergeFrom = optional(a.merge_from);
  // `_rebase_review_range` lowers it with Python's Unicode tables under the reviews lock: defer first.
  if (!isAscii(mergeFrom ?? rebaseFrom ?? "")) throw new Defer("str.lower");
  const coordinates = { base: a.base ?? null, head: a.head ?? null };
  const adjudicate = truthy(a.adjudicate);
  const record = built.row;
  const render = (row: Row): string => {
    const fixCommand = (base: unknown, head: unknown) =>
      ports.fixCommand({ repoDir, repo, ref, base, head, delta: null, rebase: null, resolves: [] });
    return verificationAction(
      { a, repoDir, repo, ref, assets: round.ap, options, fixCommand },
      row,
    );
  };
  let rendered: string | undefined;
  const base = { path, record, now, selfLimit, aliases, rebaseFrom, mergeFrom, options };
  const input = {
    ...base,
    adjudicate,
    coordinates,
    target,
    repoDir,
    // Python holds a row with unexecuted items for its verification after the write: its action is
    // rendered first, so a row the port cannot render defers before the write (b4i-r1 F1).
    writing: (row: Row) => {
      if (
        truthy(row.unexecuted) &&
        !(row.full_rebase === true && row.cap_decision === "close-and-redesign")
      )
        rendered = render(row);
    },
    beforeWrite: out.commit,
  };
  const context = { repoDir, assets, retry: retry.retry };
  const turn = ports.record(
    input,
    start === undefined ? context : { ...context, lineageStart: start },
  );
  if (turn.kind === "invalid") return action(ports, 1, turn.message);
  return { turn, options, selfLimit, ref, threshold, retry, rendered, render };
}

/** The `try` around the turn: what its `except` clauses report, or the error raised on. */
function guarded<T>(ports: Pick<RoundPorts<unknown>, "print">, run: () => T): T | number {
  try {
    return run();
  } catch (error) {
    const reported = recordFailure(error, ports.print);
    if (reported === undefined) throw error;
    return action(ports, 1, reported);
  }
}

function reviewRound<G>(a: Row, ports: RoundPorts<G>, out: Held): number {
  const opened = opening(a, ports);
  if (typeof opened === "number") return opened;
  const now = ports.now();
  const gate = ports.gate(opened.repo, now);
  const lineage = lineageRun(judged(ports.lineage?.(opened.repoDir), a, opened));
  const taken = guarded(ports, () => recordTurn(a, opened, now, ports, out, lineage.start));
  if (typeof taken === "number") return taken;
  const { turn, options, selfLimit, ref, threshold, retry } = taken;
  const recorded = turn.row;
  // A replayed row wrote nothing, so it renders its hold here, before the lineage runs.
  const closedRebase =
    recorded.full_rebase === true && recorded.cap_decision === "close-and-redesign";
  const verification =
    !closedRebase && truthy(recorded.unexecuted)
      ? (taken.rendered ?? taken.render(recorded))
      : undefined;
  lineage.after(turn, {
    max_rounds: options.max_rounds,
    stop_on_regression: options.stop_on_regression,
    after_cap_blocking: options.after_cap_blocking,
    block_followups_before_cap: options.block_followups_before_cap,
    round_counting: options.round_counting,
    block_other_in_delta: options.block_other_in_delta,
  });
  if (!turn.written && truthy(recorded.candidate_sha256) && !truthy(recorded.unexecuted))
    return action(ports, 0, "candidate already recorded for this reviewer run");
  if (closedRebase) {
    const close = capCommand(a, ref, opened.repo, opened.repoDir, "--close-and-redesign");
    return action(ports, 1, `review findings require redesign; run ${close}`);
  }
  if (verification !== undefined) {
    out.write(() => ports.hold(gate, VERIFICATION));
    return action(ports, 3, verification);
  }
  const { repo, repoDir: root, assets, path } = opened;
  const { ci, fixRound, n, record: row } = turn;
  const head = { a, path, root, repo, ref, options, selfLimit, n, recorded, row };
  const fin: Finishing = { ...head, ...turn.report, threshold, ci, fixRound, assets: assets.map };
  if (a.land !== true || ports.landCheck === undefined) return ports.finish(fin, gate, retry, out);
  const runFinish = (cap: Out) => ({
    rc: ports.finish(fin, gate, retry, cap),
    lastReason: ports.gateLastReason?.(gate),
  });
  return finishAndLand({
    finish: fin,
    retries: retry,
    runFinish,
    runLandCheck: ports.landCheck,
    out,
  });
}

/**
 * `review_round_cmd(a)`: the exit code; the lines go to `ports.print`. They wait for the ledger
 * write and the end of the report, so a round that defers prints nothing (see `held`).
 */
export function runReviewRound<G>(a: Row, ports: RoundPorts<G>): number {
  return held(direct(ports.print), (out) => reviewRoundCmd(a, { ...ports, print: out.print }, out));
}

function reviewRoundCmd<G>(a: Row, ports: RoundPorts<G>, out: Held): number {
  const root =
    a.repo_dir === undefined || a.repo_dir === null
      ? ports.defaultRepoDir()
      : expandUser(text(a, "repo_dir"), ports.home);
  const hold = ports.compatibility(root, ports.print);
  if (hold !== undefined && hold !== "") return action(ports, 3, `hold review-round; ${hold}`);
  try {
    const bound = selectedRound(a, ports.selection, root);
    return typeof bound === "string" ? action(ports, 1, bound) : reviewRound(bound, ports, out);
  } catch (error) {
    if (!(error instanceof SkillVersionHold)) throw error;
    return action(ports, 3, `hold review-round; ${error.message}`);
  }
}
