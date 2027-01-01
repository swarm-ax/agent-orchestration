// Twin-copy case-table rows (#618). Lanes (#3623, #3611, #3638 successor, ...) add their own
// small TS file under `engine/tooling/parity/twin/rows/<lane>.ts` exporting `cases` (no harness
// edits) and run before review round 1:
//   pnpm -C engine exec node tooling/parity/twin/cases.ts --rows tooling/parity/twin/rows/<lane>.ts --base origin/main
import { MINIMAL_ASSETS, type CaseSetup, type ExpectedClass, type TwinCase } from "../cases.ts";

const P_MD =
  "# P\n## Current state\n- Owner thread: t-1\n### Items\n| ID | Item | State | PR / issue | Needs owner | Note | After | Updated | Asked at | Rejected decisions |\n| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |\n| item-1 | Seed | pending | | no | | | | | |\n";
const L_JSON =
  '{"ts":"2026-12-24T11:00:00+00:00","event":"implementation","repo":"widget","ref":"github.com/acme/widget#42","role":"implementer","base":"{base}","head":"{head}"}\n{"ts":"2026-12-24T11:30:00+00:00","event":"review-round","repo":"widget","ref":"github.com/acme/widget#42","role":"reviewer","result":"clean","run_id":"r1","evidence":"ci","base":"{base}","head":"{head}"}\n';
const P = { config: { "assets.yaml": MINIMAL_ASSETS, "plans/p.md": P_MD } };
const C = { config: { "assets.yaml": MINIMAL_ASSETS } };
const L = { git: true, config: { "assets.yaml": MINIMAL_ASSETS, "ledger.jsonl": L_JSON } };
const N = "2026-12-24T12:00:00+00:00";
const r = (name: string, expected: ExpectedClass, setup: CaseSetup, cmd: string): TwinCase => ({
  name,
  expected,
  setup,
  argv: cmd.split(" "),
});

export const cases: readonly TwinCase[] = [
  // Row group (`item`): (1) motivating change: state update writes plans/p.md;
  // (2) neighbour that must still pass: done transition with --note;
  // (3) neighbour that must still hold: missing item without --new exits 1 without writing.
  r("item-pass", "pass", P, `item p item-1 --state=done --now ${N}`),
  r("item-note", "pass", P, `item p item-1 --state=done --note=ok --now ${N}`),
  r("item-hold", "hold", P, `item p missing --state=done --now ${N}`),
  // Proof rows for forge calls, ledger append, and non-mutating defer.
  r(
    "forge-probe",
    "hold",
    L,
    "land-check --ref github.com/acme/widget#42 --risk low --repo-dir {work} --adapter github --operation merge",
  ),
  r(
    "ledger-row",
    "pass",
    C,
    `log --event complete --repo widget --ref item-1 --role implementer --outcome ok --ledger {config}/ledger.jsonl --now ${N}`,
  ),
  r("defer-clean", "defer", C, "review-round --dirty --ref item-7 --run-id pass-1 --repo x"),
];
