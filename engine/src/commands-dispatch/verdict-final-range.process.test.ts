import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { pythonRegex } from "../parity/regex.ts";
import {
  flags,
  lines,
  pull,
  receipt,
  rounds,
  runCases,
  shasOf,
  type Case,
  type Checkout,
  type Fields,
} from "./verdict-harness.process.test.ts";

// A final review whose call leaves out the range its receipt pins, or names a moved one.
function history(repo: Checkout): { base: string; head: string } {
  const pinned = pull(repo);
  repo.commit("note.txt", "z");
  return pinned;
}
const range = shasOf(history);
const moved = shasOf((repo) => {
  const { head } = history(repo);
  return { base: head, head: repo.git("rev-parse", "HEAD") };
});
function fork(repo: Checkout): { base: string; head: string } {
  const { base } = history(repo);
  const side = repo.git("commit-tree", `${base}^{tree}`, "-p", base, "-m", "side");
  return { base: side, head: repo.git("rev-parse", "HEAD") };
}
const forked = shasOf(fork);
const gone = "3".repeat(40);

const prepare = (repo: Checkout): void => {
  history(repo);
};
const pinned = (over: Fields = {}): Fields =>
  receipt({ ...range, review_families: ["claude"], ...over });
const final = (over: Record<string, string | null> = {}): string[] => [
  ...flags(over),
  "--final-review",
];
const at = (base: string | null, head: string | null, over = {}): string[] =>
  final({ "--base": base, "--head": head, ...over });
const seen = (text: string): Partial<Case> => ({
  args: [...final(), "--observed", "seen.json"],
  prepare(repo) {
    prepare(repo);
    writeFileSync(join(repo.work, "seen.json"), text);
  },
});
const made = (name: string, spec: Partial<Case> = {}): Case => ({
  name,
  prepare,
  ledger: lines(pinned()),
  args: final(),
  oracleExitCode: 1,
  oracleOutput: pythonRegex(
    String.raw`^action: run orch\.py dispatch-check .*--final-review --base `,
  ),
  ...spec,
});
const held = (name: string, spec: Partial<Case> = {}): Case => ({
  name,
  prepare,
  ledger: lines(pinned()),
  args: final(),
  defers: true,
  ...spec,
});

const unnamed: Case[] = [
  made("an implicit range"),
  made("only the base named", { args: at(range.base, null) }),
  made("only the head named", { args: at(null, range.head) }),
  made("empty range values", { args: at("", "") }),
  made("an implicit range without a worker run", { args: final({ "--worker-run": null }) }),
  made("an implicit range of an implementer receipt", {
    ledger: lines(pinned({ role: "implementer" })),
  }),
  made("an implicit range of a bound receipt", {
    ledger: lines(pinned(), { ...pinned(), event: "select", worker_run: "run-1", exact_run: true }),
  }),
  made("an implicit range comes before the review cap", { ledger: lines(pinned(), ...rounds(3)) }),
  made("an implicit range keeps the checkout and files", {
    args: [...final(), "--repo-dir", ".", "--ledger", "../home/ledger.jsonl"],
  }),
  made("an implicit range keeps the observation", seen(JSON.stringify({ childRunId: "run-1" }))),
  made("an implicit range comes before an unreadable observation", seen("{")),
  held("an implicit range with an observation that must name the turn", {
    ...seen(JSON.stringify({ childRunId: "run-1" })),
    args: [...final({ "--worker-run": null }), "--observed", "seen.json"],
    ledger: lines(pinned(), { ...pinned(), event: "select", worker_run: "run-1", exact_run: true }),
  }),
  made("an expired receipt answers before the range", {
    ledger: lines(pinned({ ts: "2026-02-01T11:00:00+00:00" })),
    oracleOutput: pythonRegex("receipt expired"),
  }),
  held("an implicit range of a receipt without pins", { ledger: lines(receipt()) }),
  held("an implicit range with a half pinned receipt", {
    ledger: lines(receipt({ base: range.base })),
  }),
  held("an implicit range under another repository name", {
    args: [...final(), "--repo-name", "r"],
  }),
];

const shifted: Case[] = [
  made("a moved head", { args: at(range.base, moved.head) }),
  made("a moved base and head", { args: at(moved.base, moved.head) }),
  made("a moved range in a named checkout", {
    args: [...at(moved.base, moved.head), "--repo-dir", "."],
  }),
  made("an empty range", { args: at(moved.head, moved.head) }),
  made("a head this checkout lacks", { args: at(range.base, gone) }),
  made("a range this checkout lacks", { args: at(gone, "4".repeat(40)) }),
  made("a moved range comes before the review cap", {
    args: at(range.base, moved.head),
    ledger: lines(pinned(), ...rounds(3)),
  }),
  held("a base Python would resolve again", {
    args: at(forked.base, forked.head),
    prepare: (repo) => void fork(repo),
  }),
  held("a symbolic head", { args: at(range.base, "HEAD") }),
  held("an abbreviated base", { args: at(range.base.slice(0, 12), moved.head) }),
  held("a capitalized base", { args: at(range.base.toUpperCase(), moved.head) }),
];

void test("dispatch-check final review with an unnamed range against orch.py", () =>
  runCases(unnamed));
void test("dispatch-check final review with a moved range against orch.py", () =>
  runCases(shifted));
