import { cleanRef } from "../projection/clean-ref.ts";
import { cap, range, RIVAL, type Row, runRows } from "./direct-final-harness.process.test.ts";
import {
  action,
  capCommand,
  shadow,
  history,
  usedTurn,
  otherClaim,
  sameClaim,
  earlier,
  decided,
  otherPull,
} from "./direct-final-rivals.fixture.ts";
import { lines, ref, round } from "./verdict-harness.process.test.ts";

// Rival claims on an explicit final turn without a receipt (B11a, #3495): another turn, selection
// or pull request competing for the final-review slot before the call, and the slot, run and
// range checks around the claim. An answer matches `orch.py`, files included; a defer writes
// nothing and Python's fallback answers as the oracle.

const seeded: Row[] = [
  {
    name: "slot claimed by another turn",
    ledger: decided(cap()) + otherClaim.rows,
    expect: "deferred",
    exit: 3,
    oracle: capCommand,
  },
  {
    name: "slot claimed by the same turn",
    ledger: decided(cap()) + sameClaim.rows,
    expect: "deferred",
    exit: 0,
  },
  {
    name: "slot claimed by the same turn through a selection",
    ledger: decided(cap({ selection: "sel-9", worker_run: "run-1", exact_run: true })),
    expect: "deferred",
    exit: 1,
    oracle: action(
      "rerun dispatch-check --final-review with --selection=sel-9 and --worker-run=run-1",
    ),
  },
  {
    name: "slot claimed by another turn through a selection",
    ledger: decided(cap({ selection: "sel-9", worker_run: RIVAL, exact_run: true })),
    expect: "deferred",
    exit: 3,
    oracle: capCommand,
  },
  {
    name: "turn already used by a review round",
    ledger: lines(...usedTurn, cap()),
    expect: "deferred",
    exit: 3,
    oracle: action("dispatch a fresh reviewer turn and rerun dispatch-check --final-review"),
  },
  {
    name: "a round of another turn records a cap decision",
    ledger: decided(cap(), round({ run_id: "run-9", round: 4, cap_decision: "land" })),
    expect: "deferred",
    exit: 0,
  },
  {
    name: "final review spent by the claiming turn",
    ledger: decided(
      cap({ worker_run: RIVAL, exact_run: true, selection: null }),
      round({
        ...range,
        ref: cleanRef(ref),
        run_id: RIVAL,
        round: 4,
        outcome: "clean",
        cap_decision: "land",
      }),
    ),
    expect: "deferred",
    exit: 3,
    oracle: capCommand,
  },
  {
    name: "a closed round",
    ledger: decided(
      cap(),
      round({ ref: cleanRef(ref), run_id: "run-9", round: 4, cap_decision: "close-and-redesign" }),
    ),
    expect: "deferred",
    exit: 3,
  },
  {
    name: "older decision claimed by another turn, latest unclaimed",
    ledger: decided(
      cap({ cycle: "b".repeat(32), worker_run: RIVAL, exact_run: true, selection: null }),
      cap(),
    ),
    expect: "answered",
    exit: 0,
  },
  {
    name: "latest decision claimed by another turn",
    ledger: decided(cap({ cycle: "b".repeat(32) }), cap({ worker_run: RIVAL, exact_run: true })),
    expect: "deferred",
    exit: 3,
    oracle: capCommand,
  },
  {
    name: "another turn's earlier check row",
    ledger: lines(...history.slice(0, 2)) + earlier.rows + lines(...history.slice(2), cap()),
    files: { "ledger.jsonl.gates.json": earlier.gates ?? "{}" },
    expect: "answered",
    exit: 0,
  },
  {
    name: "another pull request's claimed slot",
    ledger: decided(
      cap(),
      cap({ ref: "github.com/o/r#13", ref_identity: otherPull, worker_run: RIVAL }),
    ),
    expect: "answered",
    exit: 0,
  },
  {
    name: "slot claimed by an encoded turn",
    ledger: decided(cap({ worker_run: "rival%2D1", exact_run: true })),
    expect: "deferred",
    exit: 3,
  },
  {
    name: "another repository's round shares the number",
    ledger: decided(cap(), shadow),
    expect: "deferred",
    exit: 0,
  },
  {
    name: "another repository's claim shares the number",
    ledger: decided(cap(), {
      ...shadow,
      event: "review-cap",
      decision: "final-review",
      worker_run: RIVAL,
    }),
    expect: "deferred",
    exit: 0,
  },
  {
    name: "no review-cap decision",
    ledger: lines(...history),
    expect: "deferred",
    exit: 3,
    oracle: capCommand,
  },
  {
    name: "decision to close and redesign",
    ledger: decided(cap({ decision: "close-and-redesign" })),
    expect: "deferred",
    exit: 3,
    oracle: capCommand,
  },
  {
    name: "decision pinning another range",
    ledger: decided(cap({ head: "f".repeat(40) })),
    expect: "deferred",
    exit: 1,
    oracle: action(`rerun dispatch-check --final-review with --base ${range.base} --head f{40}`),
  },
  {
    name: "decision without its cycle",
    ledger: decided(cap({ cycle: undefined, ts: undefined })),
    expect: "deferred",
    exit: 1,
    oracle: action("restore the timestamp of the original review-cap decision"),
  },
];

await runRows("final claim rivals", seeded);
