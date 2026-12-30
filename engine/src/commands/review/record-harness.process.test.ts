// Shared harness for the recorded-turn differential: the Python oracle around the real _record_review
// on a real ledger (the cap step's I/O, the turn's git reads and the unported tail are recording
// stubs, the ledger read, the report inputs and the store's append are real), the port with the same
// stubs as hooks, and the corpus generators. Each op owns a ledger for each side with the same bytes.
import assert from "node:assert/strict";
import fs, { appendFileSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename, dirname, join } from "node:path";

import fc from "fast-check";

import { body as capBody, capRecorder, optionsArb, stateArb } from "./cap-harness.process.test.ts";
import type { CapState } from "./cap-harness.process.test.ts";
import { ledgerEntries, recordReview, reviewWriter } from "./entry.ts";
import type { RecordPorts, Row } from "./entry.ts";
import { Defer, direct, held } from "./report-text.ts";
import { A, B, C, D, json, mostly, recorder, sha } from "./turn-harness.process.test.ts";
import type { Op } from "./turn-harness.process.test.ts";

export { ledgerLines } from "../ledger/reader.ts";
export { A, B, recorder } from "./turn-harness.process.test.ts";
export { capRecorder };
export type { CapState };

export const NOW = "2026-01-01T12:30:45";
/** `uuid.uuid4().hex` on both sides, in order. */
export const KEYS = Array.from({ length: 4 }, (_, index) => (index + 1).toString(16).repeat(32));

export const body =
  capBody +
  String.raw`
import base64, contextlib
os.environ["AO_HOST_ID"] = "host-1"
keys = []
core._ledger.installed_skill_version = lambda: "1.2.3"
mod("orch_store").uuid = types.SimpleNamespace(uuid4=lambda: types.SimpleNamespace(hex=keys.pop(0)))
real_lock = core._sqlite_lock

@contextlib.contextmanager
def lock_stub(path, **kwargs):
    with real_lock(path, **kwargs) as acquired:
        yield acquired

setattr(core, "_sqlite_lock", lock_stub)
SAME = object()

def merge_stub(core, repo_dir, record, command_args):
    requested = record["base"], record["head"]
    note("mergeRequest", None, record)
    record["old_base"], record["old_head"] = failed(state["merge"])
    return requested

def bind_stub(core, root, record, previous):
    note("bindCandidate", None, record, previous)
    record.update(failed(state["bound"]))

def gather_stub(core, a, root, assets):
    note("sameTarget", None)
    return SAME if failed(state["target"]) else object()

def ref_rows_stub(core, path, ref, names, repo_dir, events, *, strict=False):
    note("refRows", None, sorted(names))
    names.update(state["ref_names"])

def evidence_stub(core, effective, n, rows, explicit, repo_dir, catalog, options, path, names, aliases, runs,
                  command_args, retry, requested):
    note("evidence", None, n, effective, explicit, sorted(names), sorted(runs), requested)
    failed(state["evidence"] or {})

def manifest_stub(core, root, record):
    note("manifest", None, record)
    record.update(copy.deepcopy(state["manifest"]))

def ci_stub(core, args, row, emit):
    note("ci", None, row)
    seen = state["ci"]
    for line in seen["lines"]:
        emit(line)
    if "refuse" in seen:
        raise ValueError(seen["refuse"])
    row.update(copy.deepcopy(seen["fields"]))
    return list(seen["failed"]), list(seen["fixes"])

def decorate_stub(entry):
    if entry is None:
        return None
    note("decorate", None, entry)
    row = dict(entry)
    if state["identity"] is not None and "ref_identity" not in row:
        row["ref_identity"] = copy.deepcopy(state["identity"])
    return row

rounds._review_commit = lambda core, root, revision: note("checkoutHead", state["checkout"])
rounds._review_history_context = lambda *args: note("historyContext", dict(state["context"]))
rounds._review_author_runs = lambda *args, **kwargs: note("implementerRuns", set(state["implementers"]))
rounds._merge_request = merge_stub
core._review_deltas._has_full_coverage = lambda reviews, base, delta: note(
    "fullCoverage", state["coverage"], [row for _, row in reviews], base, delta)
core._repo_identity.checkout_identity = lambda core, root, **kwargs: note(
    "checkoutIdentity", set(state["names"]), kwargs["revision"])
core._repo_identity.ref_rows = ref_rows_stub
core._ledger._refs.decorate = decorate_stub
cap.refresh_locked_scope = lambda core, _inv=None: False
cap.redesign_rounds = lambda core, path, assets, repo, ref: note("redesignRounds", copy.deepcopy(state["redesign"]))
adjudicate = mod("orch_review_adjudicate")
adjudicate.prepare_adjudications = lambda core, a, path, root, row, previous, options, snapshot, runs, retry: failed(
    note("adjudications", state["outcomes"], sorted(runs)))
adjudicate.emit = lambda *args: None
correction.reconcile_adjudicated_verdict = lambda *args: None
mod("orch_review_receipts").validate_review_evidence = evidence_stub
mod("orch_review_manifest").attach_manifest = manifest_stub
mod("orch_review_identity_reporting")._record_review_ci = ci_stub
mod("orch_review_candidate").bind_staged = bind_stub
mod("orch_gate_target").gather = gather_stub

def text(path):
    with open(path, "rb") as stream:
        return stream.read().decode("latin-1")

def record_op(path, record, rebase, merge, options, adjudicate, self_limit, st):
    state.clear()
    state.update(copy.deepcopy(st))
    keys[:] = st["keys"]
    del calls[:]
    args = types.SimpleNamespace(adjudicate=adjudicate, _review_target=SAME, repo_dir="/repo")
    # The CLI always sets both coordinates; an absent one reads as None.
    given = st["coordinates"]
    args._coordinates = types.SimpleNamespace(base=given.get("base"), head=given.get("head"))
    try:
        n, effective, ci, report, written, fix_round = rounds._record_review(
            core, path, record, datetime.datetime(2026, 1, 1, 12, 30, 45), self_limit, st["aliases"], "/repo",
            rebase_from=rebase, merge_from=merge, catalog=None, assets=None, options=options, command_args=args,
            retry=retry)
    except ValueError as exc:
        return ["invalid", str(exc), list(calls), text(path)]
    snapshot, total, rung = report
    return ["recorded", n, effective, list(ci), [snapshot and list(snapshot), total, rung], written, fix_round,
            list(calls), text(path), record]

OPS = {"record": record_op}
`;

export interface RecordState extends CapState {
  readonly concurrent?: Row;
  readonly keys: string[];
  readonly checkout: string | null;
  readonly context: Row;
  readonly implementers: string[];
  readonly coverage: boolean;
  readonly bound: Row | string;
  readonly merge: unknown;
  readonly target: unknown;
  readonly coordinates: Row;
  readonly names: string[];
  readonly ref_names: string[];
  readonly outcomes: unknown[] | string;
  readonly evidence: string | null;
  readonly manifest: Row;
  readonly ci: Row;
  readonly identity: Row | null;
  readonly redesign: Row[];
  readonly aliases: Record<string, string>;
}

/** The events the turn and its report read. */
const EVENTS = ["review-round", "self-review", "escalate", "select"];
const sorted = (values: Iterable<string>) => Array.from(values).sort();

/** Only the tail guard may read the file during the race, including its newline probe. */
function checkTailReads<T>(path: string, offset: number, work: () => T): T {
  const original = fs.readSync;
  const inode = fs.statSync(path).ino;
  const reads: unknown[] = [];
  fs.readSync = (fd: number, ...args: unknown[]) => {
    if (fs.fstatSync(fd).ino === inode) reads.push(args[3]);
    return (original as (...values: unknown[]) => number)(fd, ...args);
  };
  syncBuiltinESMExports();
  let result: T;
  try {
    result = work();
  } finally {
    fs.readSync = original;
    syncBuiltinESMExports();
  }
  if (reads.some((pos) => typeof pos !== "number" || pos < offset - 1))
    throw new Error("read the ledger prefix under the reviews lock");
  return result;
}

/** The ports over the op's own ledger, with hooks that record into one call list as Python does. */
export function ports(path: string, state: RecordState, calls: unknown[][]): RecordPorts {
  const note = (call: unknown[]) => calls.push(json(call)) - 1;
  let waiting = state.concurrent;
  let locked = false;
  let checkoutCalls = 0;
  const keys = [...state.keys];
  const ci = state.ci as { lines: string[]; failed: string[]; fixes: string[]; fields: Row };
  return {
    locks: {
      lock: (_lock, work) => {
        const offset = state.concurrent ? fs.statSync(path).size : undefined;
        if (waiting) {
          appendFileSync(path, JSON.stringify(waiting) + "\n");
          waiting = undefined;
        }
        locked = true;
        try {
          const answer = offset === undefined ? work() : checkTailReads(path, offset, work);
          const accepted = calls.findIndex(([step]) => step === "refresh");
          if (accepted < 0) calls.length = checkoutCalls;
          else calls.splice(accepted, 1);
          return answer;
        } finally {
          locked = false;
        }
      },
    },
    realpath: (file) => join(realpathSync(dirname(file)), basename(file)),
    makedirs: (folder) => mkdirSync(folder, { recursive: true }),
    refresh: () => note(["refresh"]),
    checkoutIdentity: (revision) => (
      (checkoutCalls = note(["checkoutIdentity", revision]) + 1),
      state.names
    ),
    refRows: (names) => (note(["refRows", sorted(names)]), state.ref_names),
    entries: () => {
      if (locked) throw new Error("full ledger read under reviews lock");
      return ledgerEntries(path, { events: EVENTS, strict: true });
    },
    shadowMatch: (_row, admitted) => admitted,
    turn: recorder(state as unknown as Row, calls).hooks,
    cap: capRecorder(state, calls).hooks,
    tail: {
      adjudications: (_effective, { implementers }) => (
        note(["adjudications", sorted(implementers)]),
        json(state.outcomes)
      ),
      evidence: (effective, turn, view) => {
        const { record, n, implementers, requested } = turn;
        const explicit = Object.hasOwn(record, "resolves") ? record.resolves : [];
        const names = sorted(view.names);
        note(["evidence", n, effective, explicit, names, sorted(implementers), requested ?? null]);
        return state.evidence ?? undefined;
      },
      manifest: (effective) => (note(["manifest", effective]), json(state.manifest)),
      ci: (effective, emit) => {
        note(["ci", effective]);
        for (const line of ci.lines) emit(line);
        if (typeof state.ci.refuse === "string") return state.ci.refuse;
        return { failed: ci.failed, fixes: ci.fixes, fields: json(ci.fields) };
      },
    },
    redesignRounds: () => (note(["redesignRounds"]), json(state.redesign)),
    decorate: (row) => {
      note(["decorate", row]);
      const found = state.identity === null || Object.hasOwn(row, "ref_identity");
      return found ? { ...row } : { ...row, ref_identity: json(state.identity) };
    },
    admit: () => undefined,
    write: reviewWriter(
      path,
      { map: new Map(), text: "" },
      {
        env: { AO_HOST_ID: "host-1" },
        skillVersion: "1.2.3",
        durable: false,
        key: () => keys.shift() ?? "",
      },
    ),
  };
}

/** The port's answer in the oracle's shape, on the TS twin of the op's ledger. */
export function localRecord(...args: unknown[]): unknown {
  const [path, record, rebase, merge, options, adjudicate, selfLimit, state] = args as [
    string,
    Row,
    string | null,
    string | null,
    Row,
    boolean,
    number,
    RecordState,
  ];
  const twin = join(
    dirname(dirname(path)),
    `ts-${basename(dirname(path)).slice(3)}`,
    "ledger.jsonl",
  );
  const calls: unknown[][] = [];
  const answer = recordReview(
    {
      path: twin,
      record: json(record),
      now: NOW,
      selfLimit,
      aliases: new Map(Object.entries(state.aliases)),
      rebaseFrom: rebase ?? undefined,
      mergeFrom: merge ?? undefined,
      options,
      adjudicate,
      coordinates: state.coordinates,
    },
    ports(twin, state, calls),
  );
  const text = readFileSync(twin, "latin1");
  if (answer.kind === "invalid") return ["invalid", answer.message, calls, text];
  const { snapshot, total, rung } = answer.report;
  const seen = snapshot === undefined ? null : [snapshot.rounds, snapshot.decision, snapshot.final];
  const { lines, failed, fixes } = answer.ci;
  const { n, row, written, fixRound } = answer;
  return [
    "recorded",
    n,
    row,
    [lines, failed, fixes],
    [seen, total, rung ?? null],
    written,
    fixRound,
    calls,
    text,
    answer.record,
  ];
}

// The incoming turn: mostly a new review round of `x main`, sometimes a self-review.
export const recordArb = fc.record(
  {
    event: mostly("review-round", "self-review"),
    run_id: mostly("r3", "r1", "r2", "r%31"),
    repo: fc.constant("x"),
    ref: fc.constant("main"),
    base: mostly(A, C, D),
    head: mostly(B, C),
    dirty: mostly(false, true),
    result: fc.constantFrom("findings", "clean", "clean", "regression"),
    finding_classes: mostly<unknown>(undefined, { "follow-up": 1 }, { security: 1 }, {}),
    implementer: mostly<unknown>(undefined, "i1"),
    resolves: mostly<unknown>(undefined, ["r1"], ["r1", "r2"]),
    provider: fc.constant("p"),
    model: fc.constant("m"),
    note: mostly<unknown>(undefined, 'é€😀 \u2028 \u007f \u0001 quote " and \\'),
  },
  { requiredKeys: ["event", "run_id", "repo", "ref", "base", "head", "dirty", "result"] },
);
/** Keys the store adds to every row, which a repeated turn's row keeps in place. */
const STORED = { ts: "2025-12-31T09:00:00", host_id: "host-0", idempotency_key: "0".repeat(32) };
const priorArb = fc.record(
  {
    event: mostly("review-round", "self-review"),
    run_id: fc.constantFrom("r1", "r2", "r9", "f1", "r%32"),
    repo: mostly("x", "y"),
    ref: mostly("main", "old"),
    base: mostly(A, D),
    head: mostly(B, C),
    result: fc.constantFrom("findings", "clean", "regression"),
    finding_classes: mostly<unknown>(undefined, { security: 2 }, { "follow-up": 1 }),
    implementer: mostly<unknown>(undefined, "i1"),
    ts: mostly<unknown>(undefined, "2025-12-30T08:00:00"),
    skill_version: mostly<unknown>(undefined, "1.0.0"),
    checkout_head: mostly<unknown>(undefined, sha("e")),
  },
  { requiredKeys: ["event", "run_id", "repo", "ref", "base", "head", "result"] },
);
const noise = fc.constantFrom<Row>(
  { event: "select", role: "implementer", repo: "x", ref: "main", effective: "p:m-2@high" },
  { event: "select", role: "implementer", repo: "x", ref: "main", requested: "q:n@low" },
  { event: "escalate", role: "implementer", repo: "x", ref: "main", run_id: "e1" },
  { event: "friction", repo: "x", ref: "main", note: "a float", score: 0.5 },
);
/** The ledger: earlier rows, the same turn as stored (unchanged or with fewer --resolves), noise. */
export const ledgerArb = (record: Row): fc.Arbitrary<Row[]> =>
  fc
    .tuple(
      fc.array(fc.oneof({ weight: 4, arbitrary: priorArb }, { weight: 1, arbitrary: noise }), {
        maxLength: 5,
      }),
      fc.constantFrom("none", "none", "same", "stored", "fewer", "head"),
    )
    .map(([rows, turn]) => {
      if (turn === "none") return rows;
      const { resolves: _resolves, ...rest } = record;
      const stored: Row = { ...STORED, ...record };
      const same =
        turn === "same"
          ? record
          : turn === "stored"
            ? stored
            : turn === "fewer"
              ? { ...rest, ...STORED }
              : { ...record, checkout_head: sha("e") };
      return [...rows, same];
    });

export const stateArbFor = fc.record({
  cap: stateArb,
  checkout: mostly<string | null>(null, "", sha("e")),
  context: mostly<Row>({}, { implementer: "i1" }, { risk: "low" }),
  implementers: mostly<string[]>([], ["r2"], ["r3"]),
  coverage: mostly(true, false),
  bound: mostly<Row | string>({}, { candidate_parent: C }, "rebind"),
  merge: mostly<unknown>([C, D], "review the full range"),
  target: mostly<unknown>(true, false),
  coordinates: mostly<Row>({ base: A, head: B }, {}, { base: A }, { base: "", head: B }),
  names: mostly<string[]>([], ["x"], ["y"]),
  ref_names: mostly<string[]>([], ["y"]),
  outcomes: mostly<unknown[] | string>([], "use a fresh --from-report"),
  evidence: mostly<string | null>(null, "record the evidence first"),
  manifest: mostly<Row>({}, { candidate_manifest_sha256: "f".repeat(64) }),
  ci: mostly<Row>(
    { lines: [], failed: [], fixes: [], fields: {} },
    {
      lines: ["ci: unit failed"],
      failed: ["unit"],
      fixes: ["rerun unit"],
      fields: { red_ci: true },
    },
    { lines: ["ci: red"], refuse: "use the original CI result" },
  ),
  identity: mostly<Row | null>(null, {
    version: 1,
    kind: "local",
    namespace: "x",
    local_id: "main",
  }),
  redesign: mostly<Row[]>([], [{ run_id: "r1", result: "findings" }]),
  aliases: mostly<Record<string, string>>({}, { y: "x" }, { x: "y" }),
});

/** One op and the ledger rows its two ledgers start with. */
export interface Case {
  readonly op: Op;
  readonly rows: readonly Row[];
}

export const caseArb = (folder: (index: number) => string): fc.Arbitrary<(index: number) => Case> =>
  recordArb.chain((record) =>
    fc
      .tuple(
        ledgerArb(record),
        mostly<string | null>(null, C, `${D}..${C}`),
        mostly<string | null>(null, C),
        fc.oneof(
          optionsArb,
          optionsArb.map((options) => ({ ...options, chain_automatic_merges: true })),
        ),
        mostly(false, true),
        mostly(2, 0, 1, 5),
        stateArbFor,
      )
      .map(([rows, rebase, merge, options, adjudicate, selfLimit, hooks]) => {
        const { cap, ...rest } = hooks;
        const state = { ...cap, ...rest, keys: KEYS };
        return (index: number): Case => ({
          op: [
            "record",
            join(folder(index), "ledger.jsonl"),
            record,
            rebase,
            merge,
            options,
            adjudicate,
            selfLimit,
            state,
          ],
          rows,
        });
      }),
  );

export function silentDefer(reason: string, run: () => void): void {
  const printed: string[] = [];
  assert.throws(
    () =>
      held(
        direct((line) => printed.push(line)),
        (out) => {
          out.print("pending review");
          run();
        },
      ),
    (error) => error instanceof Defer && error.message === reason && printed.length === 0,
  );
}
