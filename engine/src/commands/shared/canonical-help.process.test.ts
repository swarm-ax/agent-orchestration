import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import test, { after } from "node:test";

import contract from "../../../contracts/cli-v1.json" with { type: "json" };
import { describe } from "../../mcp/describe.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { canonicalHelp } from "./canonical-help.ts";
import { helpText } from "./help.ts";

const skill = new URL("../../../../skills/agent-orchestration/scripts/orch.py", import.meta.url)
  .pathname;
const oracle = process.env.ORCH_BIN ?? "";
const box = mkdtempSync(`${process.env.TMPDIR ?? "/tmp"}/canonical-help-`);
after(() => rmSync(box, { recursive: true, force: true }));
const env = { HOME: box, LC_ALL: "C", NO_COLOR: "1" };

const commands = [
  "board",
  "decide",
  "failure",
  "plan",
  "policy",
  "prod-check",
  "report",
  "scope",
  "usage",
] as const;
// `--idempotency-key` and friends are parsed but hidden from help; the contract records them.
const hidden: Record<(typeof commands)[number], readonly string[]> = {
  board: ["--all", "--idempotency-key", "--now"],
  decide: ["--idempotency-key", "--reuse"],
  failure: ["--idempotency-key"],
  plan: ["--idempotency-key"],
  policy: ["--idempotency-key"],
  "prod-check": ["--idempotency-key"],
  report: ["--idempotency-key"],
  scope: ["--idempotency-key", "--ledger", "--now"],
  usage: ["--idempotency-key", "--ledger", "--now"],
};
const flagPattern = pythonRegex("--[a-z-]+", "g");
const columns = pythonRegex(" {2,}");

function python(argv: readonly string[]): string {
  const [file, lead] = oracle !== "" ? [oracle, []] : ["python3", [skill]];
  const found = spawnSync(file, [...lead, ...argv], {
    cwd: box,
    env: {
      ...env,
      PATH: process.env.PATH,
      AO_NATIVE: "0",
      _AO_HANDED_OFF: "1",
      PYTHONDONTWRITEBYTECODE: "1",
    },
    encoding: "utf8",
  });
  assert.deepEqual([found.status, found.stderr], [0, ""]);
  return found.stdout;
}

/** The one canonical format: compact aliases and the launcher's name for the command. */
const canonical = (text: string): string =>
  text
    .replace("usage: orch.py ", "usage: scripts/orch ")
    .replace("example: python3 scripts/orch.py ", "example: scripts/orch ")
    .replaceAll("--repo DIR, --repo-dir DIR", "--repo, --repo-dir DIR");

const parsed = (command: string, stdout: string) =>
  describe(command, () =>
    Promise.resolve({ jsonrpc: "2.0", id: 1, result: { status: 0, stdout, stderr: "" } }),
  );

for (const command of commands) {
  void test(`${command} canonical help matches argparse and the CLI contract`, async () => {
    const source = python([command, "--help"]);
    const expected = canonical(source);
    const found = canonicalHelp(command, ["--help"]) ?? "";
    assert.equal(canonicalHelp(command, ["-h"]), found);
    assert.equal(helpText(command, ["--help"], env, false), found);
    assert.deepEqual(await parsed(command, found), await parsed(command, expected));
    assert.equal(found.split("\n").at(-2), expected.split("\n").at(-2));
    // Python before 3.13 prints both metavariables and may wrap or align differently.
    if (!source.includes("--repo DIR, ")) assert.equal(found, expected);
    const listed = found
      .split("\n")
      .filter((line) => line.startsWith("  -"))
      .flatMap((line) => line.trim().split(columns, 1)[0]?.match(flagPattern) ?? [])
      .filter((flag) => flag !== "--help");
    assert.deepEqual(
      [...new Set([...listed, ...hidden[command]])].sort(),
      contract.orch[command],
      `${command}: cli-v1.json and the canonical help drifted`,
    );
  });
}

void test("plan actions share the plan help", () => {
  for (const action of ["close", "reopen"]) {
    assert.equal(python(["plan", action, "--help"]), python(["plan", "--help"]));
    assert.equal(canonicalHelp("plan", [action, "-h"]), canonicalHelp("plan", ["--help"]), action);
  }
});

const refused: readonly (readonly [string, readonly string[], string])[] = [
  ["plan", ["bogus", "--help"], "argparse refuses the action before it reads --help"],
  ["plan", ["close", "name", "--help"], "only the bare action forms are modelled"],
  ["board", ["--full", "--help"], "argparse may reject an earlier argument"],
  ["failure", ["--full", "--help"], "the severity scale is not part of this help"],
  ["board", ["--help", "--full"], "argument order is not modelled"],
  ["policy", ["--hel"], "argparse prefixes are not modelled"],
  ["review-round", ["--help"], "owned by Lane 5"],
  ["constructor", ["--help"], "not a command"],
];

void test("other forms have no canonical help", () => {
  for (const [command, argv, reason] of refused)
    assert.equal(canonicalHelp(command, argv), undefined, reason);
});

void test("worktrees help lists the engine-only command's flags, as cli-v1.json records them", () => {
  const listed = (canonicalHelp("worktrees", ["--help"]) ?? "")
    .split("\n")
    .filter((line) => line.startsWith("  -"))
    .flatMap((line) => line.trim().split(columns, 1)[0]?.match(flagPattern) ?? [])
    .filter((flag) => flag !== "--help");
  assert.deepEqual([...new Set([...listed, "--idempotency-key"])].sort(), contract.orch.worktrees);
});
