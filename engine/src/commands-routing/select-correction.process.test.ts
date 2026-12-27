import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";

import {
  fixture,
  jsonLine,
  provenRound,
  pythonSelect,
  taken,
  type Box,
} from "../../tooling/parity/select-journal-fixture.ts";
import { pythonRegex } from "../parity/regex.ts";
import { writeGuard } from "../slice-router/wrote.ts";
import { runSelect } from "./entry.ts";

const ref = "github.com/acme/orchard#7";
const offers = "claude:claude-sonnet-5-5,codex:gpt-6-2-sol";
const correction = '- Review-options: {"post_cap_fix_review":"once"}\n';
const scoped =
  '- High risk: src/**\n- Review-options: {"post_cap_fix_review":"once","by_harness":{"t3":{"cross_family_high_risk":true}}}\n';
const SCOPE_EVENTS = [
  "implementation",
  "review-round",
  "select",
  "complete",
  "self-review",
] as const;
type ScopeEvent = (typeof SCOPE_EVENTS)[number];
type ForeignEvent = ScopeEvent | "review-cap";

const git = (b: Box, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.invalid", ...args], {
    cwd: b.work,
    env: b.env.env,
    encoding: "utf8",
  }).trim();

type Example = {
  name: string;
  policy?: string;
  foreign?: readonly ForeignEvent[];
  final?: "open" | "absent";
  floor?: boolean;
  extra?: string[];
  reason?: string;
  marker?: string;
  race?: "target" | "toctou-implementation";
  exit?: number;
  rounds?: "complete" | "fix" | "other" | "bad-target" | "empty";
  snapshot?: "prior" | "broken" | "current" | "invalid";
  snapshotExtra?: Record<string, unknown>;
};

function checkout(b: Box, spec: Example) {
  const commit = (file: string, body: string) => {
    writeFileSync(join(b.work, file), body);
    git(b, "add", ".");
    git(b, "commit", "-qm", "test");
    return git(b, "rev-parse", "HEAD");
  };
  const policy = "## Orchestration\n\n- Repo-name: orchard\n";
  const first = commit("AGENTS.md", policy + (spec.policy ?? correction));
  git(b, "checkout", "-qb", "feature");
  writeFileSync(join(b.work, "AGENTS.md"), policy);
  mkdirSync(join(b.work, "src"));
  const fork = commit("other", "work");
  if (spec.rounds === "empty") git(b, "commit", "--allow-empty", "-qm", "unchanged patch");
  const head = spec.rounds === "empty" ? git(b, "rev-parse", "HEAD") : commit("src/code", "change");
  git(b, "checkout", "-q", "feature");
  git(b, "update-ref", "refs/remotes/origin/main", first);
  git(b, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  return { base: first, head, fork };
}

function foreignLine(event: ForeignEvent): string {
  return jsonLine({
    event,
    repo: "grove",
    ref: "#7",
    ...(event === "review-round"
      ? { round: 1, result: "clean" }
      : event === "review-cap"
        ? { decision: "final-review" }
        : {}),
  });
}

function initialLedger(spec: Example, base: string, head: string, fork: string) {
  const { ref_identity } = provenRound(0);
  const cap = {
    event: "review-cap",
    ref,
    repo: "orchard",
    ref_identity,
    decision: "final-review",
    ...(spec.snapshot
      ? {
          base,
          head: spec.snapshot === "current" ? head : fork,
          cycle: "cycle-1",
          cap_v1: spec.snapshot === "invalid" ? 2 : 1,
          spend_run: spec.snapshot === "broken" ? "bad" : "run-20",
          candidate: "ORIGINAL",
          fix_origin: null,
          ...spec.snapshotExtra,
        }
      : {}),
  };
  const rounds = [0, 1, 2]
    .map((index) =>
      jsonLine(
        provenRound(index, 7, undefined, {
          base,
          head: spec.rounds === "fix" || spec.rounds === "empty" ? fork : head,
          ...(spec.rounds === "bad-target" ? { version_target: ["bad"] } : {}),
          implementer: spec.rounds === "other" ? "gpt-6-2-sol" : "claude-opus-5-5",
        }),
      ),
    )
    .join("");
  const foreign = (spec.foreign ?? []).map(foreignLine).join("");
  return foreign + rounds + (spec.final === "open" ? jsonLine(cap) : "");
}

function argumentsFor(spec: Example, base: string, head: string): string[] {
  return [
    "--role",
    "reviewer",
    "--ref",
    ref,
    "--repo-dir",
    ".",
    "--implementer",
    "claude-opus-5-5",
    "--complexity",
    "trivial",
    "--risk",
    "low",
    "--available",
    offers,
    "--base",
    base,
    "--head",
    head,
    "--final-review",
    ...(spec.floor === true ? [] : ["--run-id", "turn-1"]),
    ...(spec.extra ?? []),
  ];
}

function stableLedger(b: Box, start: string) {
  return readFileSync(b.ledger, "utf8")
    .slice(start.length)
    .replaceAll(
      pythonRegex(String.raw`"(ts|idempotency_key|cycle)":"[^"]*"`, "g"),
      '"$1":"dynamic"',
    );
}

function clearLocks(ledger: string) {
  const folder = dirname(ledger);
  for (const name of readdirSync(folder)) {
    if (name.includes(".lock")) rmSync(join(folder, name), { force: true });
  }
}

function expectedMarks(foreign: readonly ForeignEvent[]) {
  const readers: string[] = [];
  if (foreign.some((e) => e === "review-cap" || e === "review-round")) readers.push("cap");
  if (foreign.some((e) => e !== "review-cap")) readers.push("scope");
  return readers.map((reader) => ({ reader, current: "distinct", shadow: "unresolved" }));
}

function checkToctou(b: Box, args: string[], start: string) {
  const added = foreignLine("implementation");
  let reloads = 0;
  let locks = 0;
  b.env.selectHooks = {
    beforeLock: (attempt) => {
      assert.equal(attempt, 0, "retry must defer before lock admission");
      locks += 1;
      appendFileSync(b.ledger, added);
    },
    onReload: () => {
      reloads += 1;
    },
  };
  const result = runSelect(args, b.env);
  assert.deepEqual(result, { kind: "defer", reason: "final review correction policy" });
  assert.equal(locks, 1);
  assert.equal(reloads, 1);
  assert.equal(readFileSync(b.ledger, "utf8"), start + added);
  assert.equal(writeGuard(["select", ...args]), undefined);

  const p = pythonSelect(b, args);
  assert.equal(p.status, 0, p.stdout + p.stderr);
  const expected = taken(b, start + added, { exit: p.status, stdout: p.stdout, stderr: p.stderr });
  const scopeMarks = expectedMarks(["implementation"]);
  assert.deepEqual(
    expected.rows.map((row) => (row as Record<string, unknown>)["ref_shadow"]),
    [scopeMarks, scopeMarks],
  );
}

function checkAnswer(b: Box, spec: Example, args: string[], head: string, start: string) {
  if (spec.race === "toctou-implementation") return checkToctou(b, args, start);
  const p = pythonSelect(b, args);
  assert.equal(p.status, spec.exit ?? 0, p.stdout + p.stderr);
  if (spec.marker !== undefined) assert.ok(p.stdout.includes(spec.marker), p.stdout);
  const bytes = stableLedger(b, start);
  const expected = taken(b, start, { exit: p.status, stdout: p.stdout, stderr: p.stderr });
  if (spec.foreign && spec.foreign.length > 0) {
    const marks = expectedMarks(spec.foreign);
    assert.deepEqual(
      expected.rows.map((row) => (row as Record<string, unknown>)["ref_shadow"]),
      [marks, marks],
    );
  }
  clearLocks(b.ledger);
  if (spec.race === "target")
    b.env.selectHooks = {
      beforeLock: () => git(b, "update-ref", "refs/remotes/origin/main", head),
    };
  if (spec.reason !== undefined && spec.race === undefined)
    b.env.selectHooks = { beforeLock: () => assert.fail("deferred after lock admission") };
  const result = runSelect(args, b.env);
  if (spec.reason !== undefined) {
    assert.deepEqual(result, { kind: "defer", reason: spec.reason });
    assert.equal(readFileSync(b.ledger, "utf8"), start);
    if (spec.race === undefined)
      assert.deepEqual(
        readdirSync(dirname(b.ledger)).filter((name) => name.includes(".lock")),
        [],
      );
    assert.equal(writeGuard(["select", ...args]), undefined);
    return;
  }
  assert.equal(result.kind, "handled", JSON.stringify(result));
  assert.equal(stableLedger(b, start), bytes);
  const actual = taken(b, start, {
    exit: result.exitCode,
    stdout: result.stdout,
    stderr: result.stderr,
  });
  if (expected.rows.length === 2 && !spec.snapshot) {
    for (const answer of [expected, actual]) {
      const [receipt, cap] = answer.rows as { cycle: string }[];
      assert.ok(receipt && cap);
      assert.match(receipt.cycle, pythonRegex(String.raw`^[a-f0-9]{32}\Z`));
      assert.equal(receipt.cycle, cap.cycle);
      receipt.cycle = cap.cycle = "generated";
    }
  }
  assert.deepEqual(actual, expected);
}

function exercise(b: Box, spec: Example) {
  const { base, head, fork } = checkout(b, spec);
  const start = initialLedger(spec, base, head, fork);
  writeFileSync(b.ledger, start);
  checkAnswer(b, spec, argumentsFor(spec, base, head), head, start);
}

const foreignCases: Example[] = [
  ...SCOPE_EVENTS.map((event): Example => ({
    name: "standalone foreign " + event + " defers before lock",
    foreign: [event],
    rounds: "fix",
    final: "absent",
    reason: "final review correction policy",
  })),
  ...SCOPE_EVENTS.map((event): Example => ({
    name: "foreign review-cap + " + event + " defers before lock",
    foreign: ["review-cap", event],
    rounds: "fix",
    final: "absent",
    reason: "final review correction policy",
  })),
  {
    name: "foreign review-cap only fast path matches Python",
    foreign: ["review-cap"],
    rounds: "fix",
    final: "absent",
  },
  {
    name: "TOCTOU foreign implementation beforeLock defers on retry",
    rounds: "fix",
    final: "absent",
    race: "toctou-implementation",
  },
];

const reservationCases: Example[] = [
  {
    name: "malformed reservation version",
    rounds: "fix",
    snapshot: "invalid",
    final: "open",
    exit: 3,
    marker: "restore version 1 review-cap snapshots",
  },
  {
    name: "existing slot needs its stored fields",
    rounds: "complete",
    snapshot: "current",
    final: "open",
    reason: "final review correction policy",
  },
  {
    name: "scoped correction",
    policy: scoped,
    rounds: "complete",
    final: "absent",
    marker: "risk promoted",
  },
  {
    name: "unbound correction requires recovery",
    rounds: "complete",
    final: "absent",
    floor: true,
    exit: 3,
    reason: "final review correction policy",
  },
  { name: "same tree with a new commit", rounds: "empty", final: "absent" },
  {
    name: "malformed historical target",
    rounds: "bad-target",
    final: "absent",
    exit: 3,
    reason: "final review correction policy",
    marker: "missing historical target",
  },
  { name: "first corrected patch", rounds: "fix", final: "absent" },
  { name: "correction replays prior reservation", rounds: "fix", snapshot: "prior", final: "open" },
  {
    name: "correction rejects inconsistent spend",
    rounds: "fix",
    snapshot: "broken",
    final: "open",
    exit: 3,
    marker: "restore the original spend receipt",
  },
  {
    name: "prior reservation with reviewer role defers to Python",
    rounds: "fix",
    snapshot: "prior",
    snapshotExtra: { role: "reviewer" },
    final: "open",
    exit: 0,
    reason: "other rows name the pull request",
  },
  {
    name: "inconsistent reservation with reviewer role defers to Python",
    rounds: "fix",
    snapshot: "broken",
    snapshotExtra: { role: "reviewer" },
    final: "open",
    exit: 0,
    reason: "other rows name the pull request",
  },
  {
    name: "blank cycle validates before spend mismatch",
    rounds: "fix",
    snapshot: "broken",
    snapshotExtra: { cycle: "  " },
    final: "open",
    exit: 3,
    marker: "empty identity or control character",
    reason: "invalid cap identity",
  },
  {
    name: "correction defers alternate authors",
    rounds: "other",
    final: "absent",
    reason: "final review correction policy",
  },
  {
    name: "correction target race",
    rounds: "complete",
    final: "absent",
    race: "target",
    reason: "unresolved review target",
  },
];

for (const spec of [...foreignCases, ...reservationCases])
  await test("select correction " + spec.name, () => fixture((b) => exercise(b, spec)));
