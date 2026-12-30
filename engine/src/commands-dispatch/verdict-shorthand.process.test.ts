import { pythonRegex } from "../parity/regex.ts";
import {
  type Case,
  type Fields,
  flags,
  lines,
  receipt,
  runCases,
} from "./verdict-harness.process.test.ts";

const ref = "#12";
const identity = { version: 1, kind: "unverified", item_kind: "unknown", item_id: "12", claim: "" };
const pr = {
  version: 1,
  authority: "github.com",
  repo_path: "o/r",
  kind: "pr",
  item_id: "12",
  proof: { fetch: "github.com/o/r" },
};
const local = (id: string): Fields => ({ version: 1, kind: "local", namespace: "r", local_id: id });
const selection = (role: string, over: Fields = {}): Fields =>
  receipt({ ref, role, exact_shorthand: true, ref_identity: identity, ...over });

const row = (event: string, over: Fields = {}): Fields => ({
  event,
  ts: "2026-03-02T10:00:00+00:00",
  repo: "r",
  ref,
  run_id: "old-1",
  ref_identity: identity,
  ...over,
});
const attempt = (over: Fields): Fields[] => [
  row("select-receipt", { exact_shorthand: true, ...over }),
  row("select", { worker_run: "old-run", exact_run: true, ...over }),
  row("dispatch-check", { result: "ok", ...over }),
];

const history: Fields[] = [
  ...attempt({ ref_shadow: [{ reader: "cap", current: "same", shadow: "unresolved" }] }),
  ...attempt({ run_id: "old-2", ref: "github.com-o-r#12", ref_identity: pr }),
  ...attempt({ run_id: "old-3", ref: "12-follow-up", ref_identity: local("12-follow-up") }),
  row("complete", { outcome: "ok", findings: 2 }),
  row("escalate", { ref: "github.com-o-r#12", ref_identity: pr, from: "a", to: "b" }),
  row("friction", { component: "skill:other", ref_identity: undefined }),
];

const native = (role: string, name: string, rows: Fields[], over: Partial<Case> = {}): Case => ({
  name: `shorthand ${role} ${name}`,
  ledger: lines(selection(role), ...rows),
  args: flags({ "--ref": ref }),
  remote: "https://github.com/o/r.git",
  ...over,
});

const left = (name: string, rows: Fields[], over: Partial<Case> = {}): Case => ({
  name: `shorthand implementer defers ${name}`,
  ledger: lines(selection("implementer"), ...rows),
  args: flags({ "--ref": ref }),
  remote: "https://github.com/o/r.git",
  defers: true,
  ...over,
});

await runCases([
  ...["implementer", "reviewer"].flatMap((role) => [
    native(role, "binds its first turn", []),
    native(role, "binds beside rows spelling its number", history),
    native(role, "binds an encoded worker turn", history, {
      args: flags({ "--ref": ref, "--worker-run": "run:thread%3Amcp%3A1%3Aattempt%3A1" }),
    }),
    native(role, "inherits a legacy receipt identity", [], {
      ledger: lines(selection(role, { ref_identity: undefined })),
    }),
    native(role, "refuses a conflicting context", history, {
      args: flags({ "--ref": ref, "--risk": "high" }),
    }),
  ]),
  native("orchestrator", "binds beside rows spelling its number", history, {
    ledger: lines(
      selection("orchestrator", {
        complexity: null,
        risk: null,
        rubric: {
          size: 1,
          uncertainty: 1,
          deps: 1,
          consequences: 1,
          verification: 1,
          coordination: 1,
        },
      }),
      ...history,
    ),
  }),
  left("a bound replay", [], { before: flags({ "--ref": ref }) }),
  ...["implementer", "reviewer"].flatMap((role): Case[] => {
    const conflict = (name: string, over: Partial<Case>): Case => ({
      name: `shorthand ${role} defers ${name}`,
      ledger: lines(selection(role), row("complete", { repo: "old" })),
      args: flags({ "--ref": ref }),
      remote: "https://github.com/o/r.git",
      defers: true,
      refused: true,
      ...over,
    });
    return [
      conflict("a row of an earlier Repo-name", { history: ["old"] }),
      conflict("a row of an earlier Repo-name in another case", {
        history: ["R"],
        ledger: lines(selection(role), row("complete", { repo: "R" })),
      }),
      conflict("a checkout row beside another repository's receipt", {
        ledger: lines(selection(role, { repo: "other" }), row("complete")),
      }),
      conflict("a receipt-repository row from another checkout", {
        ledger: lines(selection(role, { repo: "other" }), row("complete", { repo: "other" })),
      }),
      native(
        role,
        "refuses a wrong ref beside an unrelated repository's row",
        [
          row("complete", {
            repo: "old",
            ref: "#13",
            ref_identity: { ...identity, item_id: "13" },
          }),
        ],
        {
          args: flags({ "--ref": "#13" }),
          strictState: true,
          oracleOnlyCache: "selection",
          oracleExitCode: 1,
          oracleOutput: pythonRegex(
            String.raw`^action: pass the same --ref and repository used for select\n\Z`,
          ),
        },
      ),
    ];
  }),
  left("a review round", [row("review-round", { round: 1, outcome: "findings" })]),
  left("a cap decision", [row("review-cap", { decision: "final-review" })]),
  left("an implementation row", [row("implementation")]),
  left("another repository's forge label", [
    row("select", { repo: "other", ref: "github.com/o/r#12", ref_identity: pr }),
  ]),
  left("a second row of its run", [row("select", { run_id: "sel-1", worker_run: "run-0" })]),
  ...[
    "cap_decision",
    "blocking",
    "pin",
    "pinned",
    "disputed_authorship",
    "author_conflict",
    "parent_conflict",
    "base",
    "head",
    "candidate_parent",
  ].map((field) => left(`a row with ${field}`, [row("select", { [field]: "x" })])),
  left("an unreserved worker turn", [], { args: flags({ "--ref": ref, "--worker-run": null }) }),
]);
