// Shared harness for the cap report and report input differential tests: the round report body
// plus the real _finish_recording and _report_inputs, with the identity router's bundle and the
// ledger reader faked on both sides.
import fc from "fast-check";

import { PyOSError, PyValueError } from "../landing/forge/errors.ts";
import { finishRecording, reportInputs } from "./entry.ts";
import type { CapBundle, CapSnapshot, Positioned, Row } from "./entry.ts";
import {
  body as roundBody,
  port,
  roundInput,
  specArb,
} from "./round-report-harness.process.test.ts";
import { A, B, C, json, mostly, runId } from "./turn-harness.process.test.ts";

export const body =
  roundBody +
  String.raw`
state = {}

def ensure_bundle(core, *, reader, **kwargs):
    spec = state["bundle"]
    if spec in (None, "oserror", "valueerror"):
        if spec:
            raise OSError("denied") if spec == "oserror" else ValueError("bad")
        return None
    ns = types.SimpleNamespace
    slots = [ns(latest_entry=ns(run_id=run)) for run in spec["slots"]]
    count = ns(dedup_slots=slots, unresolved_slot_digests=("d",) if spec["unresolved"] else (),
               lower_display_count=spec["lower"])
    item = ns(reason_code="verified_transfer" if spec["transferred"] else "same")
    return ns(count_view=count, snapshot=ns(same_items=[item], request=ns(raw_ref=spec["raw"])))

router.ensure_bundle = ensure_bundle

def finish(spec):
    a, gate, ci = args(spec)
    state["bundle"] = spec.get("bundle")
    snap = spec["snapshot"]
    snapshot = snap and (snap["rounds"], snap["decision"], snap["final"])
    with contextlib.redirect_stdout(Tee()):
        rc = rounds._finish_recording(core, a, "/nonexistent/ledger.jsonl", spec["root"], spec["repo"], spec["ref"],
                                      spec["options"], gate, spec["self_limit"], spec["n"], spec["recorded"],
                                      spec["row"], fix_retry, ci, (snapshot, spec["total"], spec["rung"]),
                                      spec["fix_round"])
    return [rc, [e for e in events if e[0] != "retry"], [e for e in events if e[0] == "retry"]]

def inputs(spec):
    events.clear()
    class Backend:
        def iter_entries(self, strict=False):
            events.append(["entries", strict])
            for position, row in spec["entries"]:
                yield position, copy.deepcopy(row)
    def redesign_rounds(core, path, assets, repo, ref):
        events.append(["redesign", repo, ref])
        return copy.deepcopy(spec["redesign"])
    core._ledger.backend, cap.redesign_rounds = (lambda path: Backend()), redesign_rounds
    snap = spec["snapshot"]
    snapshot = snap and (snap["rounds"], snap["decision"], snap["final"])
    found, total, rung = rounds._report_inputs(core, "/nonexistent/ledger.jsonl", spec["record"], spec["effective"],
                                               spec["previous"], spec["aliases"], {}, snapshot)
    return [found and list(found), total, rung, list(events)]

OPS = {"finish": finish, "inputs": inputs}
`;

function bundle(spec: unknown): () => CapBundle | undefined {
  return () => {
    if (spec === "oserror") throw new PyOSError("denied");
    if (spec === "valueerror") throw new PyValueError("bad");
    if (spec === null || spec === undefined) return undefined;
    const { slots, unresolved, lower, transferred, raw } = spec as Row;
    return {
      slotRuns: slots as unknown[],
      unresolved: unresolved as boolean,
      lowerDisplayCount: lower as number,
      transferred: transferred as boolean,
      rawRef: raw,
    };
  };
}

function snapshot(value: unknown): CapSnapshot | undefined {
  if (value === null) return undefined;
  const { rounds, decision, final } = value as Row;
  return { rounds: rounds as Row[], decision: decision as Row, final: final as Row };
}

const threshold = (spec: Row): number =>
  ((spec.assets as Row).preferences as { escalation: { findings: number } }).escalation.findings;

/** The ports' answers, shaped as the oracle's. */
export const local: Record<string, (...args: unknown[]) => unknown> = {
  finish(raw) {
    const spec = json(raw) as Row;
    const events: unknown[][] = [];
    const { counterexample: _, ...input } = roundInput(spec);
    const rc = finishRecording(
      {
        ...input,
        threshold: threshold(spec),
        root: spec.root,
        repo: spec.repo,
        snapshot: snapshot(spec.snapshot),
        fixRound: spec.fix_round as boolean,
        bundle: bundle(spec.bundle),
      },
      port(events),
    );
    // The report holds its lines and gate calls until it ends, so the retry command it builds on the
    // way (no output) is logged before them: the retries are compared as their own list.
    const retry = (event: unknown[]) => event[0] === "retry";
    return [rc, events.filter((event) => !retry(event)), events.filter(retry)];
  },
  inputs(raw) {
    const spec = json(raw) as Row;
    const events: unknown[][] = [];
    const found = reportInputs(
      {
        record: spec.record as Row,
        effective: spec.effective as Row,
        previous: (spec.previous as Row | null) ?? undefined,
        aliases: new Map(Object.entries(spec.aliases as Record<string, string>)),
        snapshot: snapshot(spec.snapshot),
      },
      {
        entries: () => {
          events.push(["entries", true]);
          return (spec.entries as Positioned<number>[]).map<Positioned<number>>(
            ([position, row]) => [position, json<Row>(row)],
          );
        },
        shadowMatch: (_row, admitted) => admitted,
        redesignRounds: () => (
          events.push(["redesign", (spec.record as Row).repo, (spec.record as Row).ref]),
          json(spec.redesign as Row[])
        ),
      },
    );
    const shot = found.snapshot && [
      found.snapshot.rounds,
      found.snapshot.decision,
      found.snapshot.final,
    ];
    return [shot ?? null, found.total, found.rung ?? null, events];
  },
};

// The corpus: the round report's, with the pre-write cap history and the router's bundle.
const URL = "https://github.com/o/x/pull/5";
const optional = { requiredKeys: [] as never[] };
const roundArb = fc.record({
  run_id: fc.constantFrom("r0", "r1", "r%31", "r2", "w1"),
  patch_id: fc.constantFrom("p0", "p1", "p2"),
  result: fc.constantFrom("findings", "clean"),
  report: fc.constantFrom<unknown>(undefined, "https://example.com/r0"),
  evidence: fc.constantFrom<unknown>(undefined, ["pnpm test", "x".repeat(205)]),
});
const snapshotArb = fc.oneof(
  { weight: 1, arbitrary: fc.constant(null) },
  {
    weight: 12,
    arbitrary: fc.record({
      rounds: fc.array(roundArb, { maxLength: 4 }),
      decision: fc.constantFrom<Row>(
        { decision: "final-review", base: A, head: B, worker_run: "w1" },
        { decision: "final-review", base: A, head: B },
        { decision: "close-and-redesign", base: A, head: B },
        { decision: "land", base: A, head: B },
        {},
      ),
      final: fc.constant({}),
    }),
  },
);
const bundleArb = fc.oneof(
  { weight: 8, arbitrary: fc.constant<unknown>(null) },
  { weight: 1, arbitrary: fc.constantFrom<unknown>("oserror", "valueerror") },
  {
    weight: 3,
    arbitrary: fc.record({
      slots: fc.constantFrom<unknown[]>([], ["r1"], ["r%31", "w1"], ["r9"]),
      unresolved: fc.boolean(),
      lower: fc.integer({ min: 0, max: 5 }),
      transferred: fc.boolean(),
      raw: fc.constantFrom(URL, "old#5"),
    }),
  },
);
export const finishArb = fc
  .record({
    spec: specArb,
    snapshot: snapshotArb,
    bundle: bundleArb,
    root: fc.constantFrom<unknown>("/w/repo", null),
    repo: fc.constantFrom<unknown>("x", null),
    run: mostly<unknown>("r1", "r%31", "w1", null, undefined),
  })
  .map(({ spec, run, ...cap }) => {
    const recorded = run === undefined ? spec.recorded : { run_id: run, ...spec.recorded };
    return { ...spec, ...cap, recorded };
  });

const entryArb = fc.record(
  {
    event: fc.constantFrom("review-round", "review-round", "escalate", "select", "complete"),
    role: fc.constantFrom<unknown>(
      undefined,
      "implementer",
      "reviewer",
      "orchestrator",
      "unknown",
      "boss",
    ),
    repo: fc.constantFrom<unknown>("x", "x", "old", "o/x", 5),
    ref: fc.constantFrom<unknown>("main", "main", " main", "Main", "feat/x", "", undefined),
    run_id: runId,
    implementer: fc.constantFrom<unknown>("m1", "m1", "m2", undefined),
    finding_classes: fc.constantFrom<unknown>(
      undefined,
      { security: 2 },
      { "data-loss": true },
      { security: -1, "regression-vs-base": 1 },
      { "regression-vs-base": 1, "follow-up": 3 },
      null,
      ["security"],
    ),
    effective: fc.constantFrom<unknown>(
      undefined,
      "p:m1@high",
      "p/m1 @ low",
      "p:m2@xhigh",
      "bad",
      "",
    ),
    requested: fc.constantFrom<unknown>(
      undefined,
      "p:m1@turbo",
      "q:m1@low",
      "p:m1@high;",
      "p:m1@low",
    ),
    result: fc.constantFrom("findings", "clean"),
    base: fc.constantFrom(A, B),
    head: fc.constantFrom(B, C),
  },
  { requiredKeys: ["event", "run_id"] },
);
export const inputsArb = fc
  .record({
    entries: fc.array(fc.tuple(fc.integer({ min: 1, max: 3 }), entryArb), { maxLength: 9 }),
    effective: fc.record(
      {
        implementer: fc.constantFrom<unknown>("m1", "m1", "m2", null),
        cap_decision: fc.constantFrom<unknown>(
          undefined,
          undefined,
          undefined,
          "land",
          "close-and-redesign",
        ),
        run_id: runId,
        finding_classes: fc.constantFrom<unknown>({ security: 1 }, { "follow-up": 1 }, undefined),
      },
      optional,
    ),
    pending: mostly(true, false),
    previous: fc.constantFrom<unknown>("same", null, null, { run_id: "r1" }),
    snapshot: snapshotArb,
    redesign: fc.array(roundArb, { maxLength: 2 }),
    ref: mostly("main", "Main", "feat/x"),
  })
  .map(({ entries, previous, ref, pending, ...spec }) => {
    // The recorded row is a review round; ledger positions count from 0.
    const effective = pending ? { event: "review-round", ...spec.effective } : spec.effective;
    let at = -1;
    const positioned = entries.map(([gap, row]) => [(at += gap), row] as const);
    return {
      ...spec,
      effective,
      entries: positioned,
      previous: previous === "same" ? effective : previous,
      record: { repo: "x", ref },
      aliases: { old: "x" },
    };
  });
