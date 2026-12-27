import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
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
const high = '- High risk: src/**\n- Review-options: {"cross_family_high_risk":true}\n';
const git = (b: Box, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.invalid", ...args], {
    cwd: b.work,
    env: b.env.env,
    encoding: "utf8",
  }).trim();

type Example = {
  name: string;
  policy?: string;
  foreign?: "review-round" | "review-cap";
  emergency?: { target: string; provider: string };
  path?: string;
  final?: "open" | "reserved" | "absent";
  floor?: boolean;
  moved?: boolean;
  stale?: boolean;
  risk?: string;
  extra?: string[];
  reason?: string;
  marker?: string;
  race?: boolean;
  implicit?: boolean;
  named?: boolean;
  cached?: boolean;
  exit?: number;
  rounds?: "missing-spend" | "complete" | "fix" | "mixed" | "other" | "bad-target" | "empty";
  spelling?: "uppercase" | "base-only" | "head-only";
  snapshot?: "prior" | "broken" | "current" | "invalid";
};
function checkout(b: Box, spec: Example) {
  const commit = (file: string, body: string) => {
    writeFileSync(join(b.work, file), body);
    git(b, "add", ".");
    git(b, "commit", "-qm", "test");
    return git(b, "rev-parse", "HEAD");
  };
  const policy = "## Orchestration\n\n- Repo-name: orchard\n";
  const first = commit("AGENTS.md", policy + (spec.policy ?? ""));
  git(b, "checkout", "-qb", "feature");
  writeFileSync(join(b.work, "AGENTS.md"), policy);
  mkdirSync(join(b.work, "src"));
  const fork = commit("other", "work");
  if (spec.rounds === "empty") git(b, "commit", "--allow-empty", "-qm", "unchanged patch");
  const head =
    spec.rounds === "empty"
      ? git(b, "rev-parse", "HEAD")
      : commit(spec.path ?? "src/code", "change");
  git(b, "checkout", "-q", "--detach", first);
  const tip = spec.moved === true ? commit("target", "new") : first;
  git(b, "checkout", "-q", "feature");
  git(b, "update-ref", "refs/remotes/origin/main", tip);
  git(b, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  return { base: spec.stale === true ? fork : tip, head, fork };
}
function checkEmergency(spec: Example, expected: ReturnType<typeof taken>) {
  const grant = spec.emergency;
  if (grant && spec.exit === 2)
    assert.deepEqual(
      expected.rows.map((r) => (r as Record<string, unknown>)["event"]),
      ["gate"],
    );
  else if (grant) {
    const row = expected.rows[0] as Record<string, unknown> | undefined;
    assert.ok(row);
    assert.ok(String(row["rung"]).startsWith(grant.provider + ":gpt-6-3-astra@"));
    assert.deepEqual(row["candidates"], [row["rung"]]);
    if (spec.final) {
      assert.deepEqual(row["review_families"], ["anthropic", "openai"]);
      assert.deepEqual(row["usable_review_families"], ["anthropic", "openai"]);
    }
  }
}
function availableArgs({ cached, emergency }: Example): string[] {
  if (cached === true) return [];
  return [
    "--available",
    emergency ? "claude:claude-opus-5-5," + emergency.provider + ":gpt-6-3-astra" : offers,
  ];
}
function exercise(b: Box, spec: Example) {
  const { base, head, fork } = checkout(b, spec);
  if (spec.extra?.includes("--plan") === true)
    writeFileSync(
      join(b.root, "home/plans/p.md"),
      [
        "# Garden",
        "",
        "## Current state",
        "",
        "| ID | Item | State | PR / issue | Needs owner | Decisions |",
        "| --- | --- | --- | --- | --- | --- |",
        "| seed | Seed | pending | #7 | no | |",
        "",
      ].join("\n"),
    );
  const start = initialLedger(spec, base, head, fork);
  writeFileSync(b.ledger, start);
  const args = argumentsFor(b, spec, base, head);
  checkAnswer(b, spec, args, head, start);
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
        }
      : {}),
    ...(spec.final === "reserved" ? { worker_run: "claimed" } : {}),
  };
  const rounds =
    spec.rounds === undefined
      ? ""
      : [0, 1, 2]
          .map((index) =>
            jsonLine(
              provenRound(
                index,
                7,
                undefined,
                spec.rounds === "missing-spend" || (spec.rounds === "mixed" && index === 1)
                  ? {}
                  : {
                      base,
                      head: spec.rounds === "fix" || spec.rounds === "empty" ? fork : head,
                      ...(spec.rounds === "bad-target" ? { version_target: ["bad"] } : {}),
                      implementer: spec.rounds === "other" ? "gpt-6-2-sol" : "claude-opus-5-5",
                    },
              ),
            ),
          )
          .join("");
  const foreign = spec.foreign
    ? jsonLine({
        event: spec.foreign,
        repo: "grove",
        ref: "#7",
        ...(spec.foreign === "review-round"
          ? { round: 1, result: "clean" }
          : { decision: "final-review" }),
      })
    : "";
  return foreign + rounds + (spec.final && spec.final !== "absent" ? jsonLine(cap) : "");
}
function argumentsFor(b: Box, spec: Example, base: string, head: string) {
  const grant = spec.emergency;
  if (grant)
    writeFileSync(
      b.env.assetsPath,
      readFileSync(b.env.assetsPath, "utf8") +
        `    aliases: [route]\npreferences:\n  approved_emergency: ["${grant.target}:*"]\n`,
    );
  const args = [
    ...(spec.implicit === true ? [] : ["--role", "reviewer"]),
    "--ref",
    ref,
    ...(spec.implicit === true ? [] : ["--repo-dir", "."]),
    "--implementer",
    "claude-opus-5-5",
    "--complexity",
    "trivial",
    "--risk",
    spec.risk ?? "low",
    ...availableArgs(spec),
    ...(spec.spelling === "head-only"
      ? []
      : ["--base", spec.spelling === "uppercase" ? base.toUpperCase() : base]),
    ...(spec.spelling === "base-only"
      ? []
      : ["--head", spec.spelling === "uppercase" ? head.toUpperCase() : head]),
    ...(spec.final ? ["--final-review"] : []),
    ...(spec.floor === true
      ? []
      : ["--run-id", spec.named === true ? "review-" + head + "-1" : "turn-1"]),
    ...(spec.extra ?? []),
  ];
  if (spec.cached === true)
    b.env.env = { ...b.env.env, AO_ENGINE: "ts", T3CODE_THREAD_ID: undefined, CLAUDECODE: "1" };
  return args;
}
// Compare serialized field order and numeric spellings as well as decoded values.
function stableLedger(b: Box, start: string) {
  return readFileSync(b.ledger, "utf8")
    .slice(start.length)
    .replaceAll(
      pythonRegex(String.raw`"(ts|idempotency_key|cycle)":"[^"]*"`, "g"),
      '"$1":"dynamic"',
    );
}
function checkAnswer(b: Box, spec: Example, args: string[], head: string, start: string) {
  const p = pythonSelect(b, args, spec.cached);
  assert.equal(
    p.status,
    spec.exit ?? (spec.final === "reserved" || spec.final === "absent" ? 3 : 0),
    p.stdout + p.stderr,
  );
  if (spec.marker !== undefined) assert.ok(p.stdout.includes(spec.marker), p.stdout);
  const bytes = stableLedger(b, start);
  const expected = taken(b, start, { exit: p.status, stdout: p.stdout, stderr: p.stderr });
  checkEmergency(spec, expected);
  if (spec.foreign) {
    const marks = (spec.foreign === "review-round" ? ["cap", "scope"] : ["cap"]).map((reader) => ({
      reader,
      current: "distinct",
      shadow: "unresolved",
    }));
    assert.deepEqual(
      expected.rows.map((row) => (row as Record<string, unknown>)["ref_shadow"]),
      [marks, marks],
    );
  }

  if (spec.race === true)
    b.env.selectHooks = {
      beforeLock: () => git(b, "update-ref", "refs/remotes/origin/main", head),
    };
  if (spec.reason !== undefined && spec.race !== true)
    b.env.selectHooks = { beforeLock: () => assert.fail("deferred after lock admission") };
  const result = runSelect(args, b.env);
  if (spec.reason !== undefined) {
    assert.deepEqual(result, { kind: "defer", reason: spec.reason });
    assert.equal(readFileSync(b.ledger, "utf8"), start);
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
const correction = '- Review-options: {"post_cap_fix_review":"once"}\n';
const scoped =
  '- High risk: src/**\n- Review-options: {"by_harness":{"t3":{"cross_family_high_risk":true}}}\n';
const examples: Example[] = [
  ...(["review-round", "review-cap"] as const).map((foreign): Example => ({
    name: "correction with unverified foreign " + foreign,
    foreign,
    policy: correction,
    rounds: "fix",
    final: "absent",
    exit: 0,
    ...(foreign === "review-round" ? { reason: "final review correction policy" } : {}),
  })),
  {
    name: "malformed reservation version",
    policy: correction,
    rounds: "fix",
    snapshot: "invalid",
    final: "open",
    exit: 3,
    marker: "restore version 1 review-cap snapshots",
  },
  {
    name: "existing slot needs its stored fields",
    policy: correction,
    rounds: "complete",
    snapshot: "current",
    final: "open",
    reason: "final review correction policy",
  },
  {
    name: "scoped correction",
    policy: scoped.replace('{"by_harness"', '{"post_cap_fix_review":"once","by_harness"'),
    rounds: "complete",
    final: "absent",
    exit: 0,
    marker: "risk promoted",
  },

  { name: "plan range", extra: ["--plan", "p", "--ref", "seed"] },
  {
    name: "invalid plan ref",
    extra: ["--plan", "p"],
    reason: "selection plan requires a plain item ID",
    exit: 1,
  },
  {
    name: "symbolic head cannot pin correction",
    policy: correction,
    rounds: "complete",
    final: "absent",
    extra: ["--head", "HEAD"],
    reason: "final review correction policy",
  },
  {
    name: "unbound correction requires recovery",
    policy: correction,
    rounds: "complete",
    final: "absent",
    floor: true,
    reason: "final review correction policy",
  },

  { name: "implicit base", spelling: "head-only", policy: high, marker: "risk promoted" },
  { name: "HEAD base", extra: ["--base", "HEAD"], policy: high, marker: "risk promoted" },
  { name: "explicit empty base", extra: ["--base="], reason: "select review target needs Python" },
  { name: "implicit HEAD", spelling: "base-only", policy: high, marker: "risk promoted" },
  { name: "uppercase final receipt", spelling: "uppercase", final: "open" },
  { name: "HEAD final receipt", extra: ["--head", "HEAD"], final: "open", marker: "--head HEAD" },
  {
    name: "HEAD target changes",
    extra: ["--head", "HEAD"],
    race: true,
    reason: "unresolved review target",
  },
  { name: "scoped final", policy: scoped, final: "open", marker: "risk promoted" },
  {
    name: "scoped exclusion",
    policy: scoped,
    extra: ["--exclude-provider", "codex"],
    exit: 2,
    reason: "target needs an independent reviewer",
  },
  {
    name: "inactive scope",
    policy: scoped.replace("t3", "other"),
  },
  {
    name: "invalid scope",
    policy: scoped.replace("true", "1"),
    reason: "unresolved review target",
  },
  {
    name: "mixed receipts miss the first charged limit",
    policy: '- Review-options: {"post_cap_fix_review":"once","max_rounds":2}\n',
    rounds: "mixed",
    final: "absent",
    marker: "restore the ordinary review",
  },
  {
    name: "same tree with a new commit",
    policy: correction,
    rounds: "empty",
    final: "absent",
    exit: 0,
  },
  {
    name: "malformed historical target",
    policy: correction,
    rounds: "bad-target",
    final: "absent",
    reason: "final review correction policy",
    marker: "missing historical target",
  },
  { name: "first corrected patch", policy: correction, rounds: "fix", final: "absent", exit: 0 },
  {
    name: "correction replays prior reservation",
    policy: correction,
    rounds: "fix",
    snapshot: "prior",
    final: "open",
  },
  {
    name: "correction rejects inconsistent spend",
    policy: correction,
    rounds: "fix",
    snapshot: "broken",
    final: "open",
    exit: 3,
    marker: "restore the original spend receipt",
  },
  {
    name: "correction defers alternate authors",
    policy: correction,
    rounds: "other",
    final: "absent",
    exit: 0,
    reason: "final review correction policy",
  },
  {
    name: "correction target race",
    policy: correction,
    rounds: "complete",
    final: "absent",
    exit: 0,
    race: true,
    reason: "unresolved review target",
  },

  {
    name: "cached final review",
    final: "open",
    cached: true,
    marker: "orch.py --harness claude dispatch-check --final-review",
  },
  { name: "ordinary range" },
  { name: "HEAD range", extra: ["--head", "HEAD"], policy: high, marker: "risk promoted" },
  {
    name: "semicolon in parenthesized glob requires independent review",
    policy: high.replace("src/**", "src/(a;b)"),
    path: "src/(a;b)",
    marker: "risk promoted",
  },
  {
    name: "semicolon in backtick glob promotes final review",
    policy: high.replace("src/**", "docs/**; src/`a;b`"),
    path: "src/`a;b`",
    final: "open",
    marker: "risk promoted",
  },
  {
    name: "semicolon in parenthesized class does not expose a glob",
    policy: high.replace("src/**", "class:billing (foo; src/**; bar)"),
  },
  {
    name: "semicolon in backtick class does not expose a glob",
    policy: high.replace("src/**", "class:billing `foo; src/**; bar`; docs/**"),
  },
  {
    name: "semicolon in glob with only same-family offers",
    policy: high.replace("src/**", "src/(a;b)"),
    path: "src/(a;b)",
    extra: ["--exclude-provider", "codex"],
    exit: 2,
    reason: "target needs an independent reviewer",
  },
  { name: "nonmatching rule", policy: "- High risk: docs/**\n" },
  { name: "stale final uses checkout policy", final: "open", stale: true, policy: high },
  { name: "final floor without a decision", final: "absent", floor: true },
  {
    name: "overridden final with short prefix",
    extra: ["--fi", "--ba=bad"],
    final: "open",
    reason: "select review target needs Python",
  },
  {
    name: "invalid target policy",
    policy: "- Review-options: broken\n",
    reason: "unresolved review target",
  },
  { name: "implicit reviewer floor", implicit: true, floor: true },
  { name: "implicit final with named observation", implicit: true, final: "open", named: true },
  { name: "recheck target under lock", race: true, reason: "unresolved review target" },
  { name: "risk promotion before cap", policy: high, final: "reserved", marker: "risk promoted" },
  {
    name: "target review unavailable",
    extra: ["--head", "0".repeat(40)],
    reason: "unresolved review target",
  },
  {
    name: "correction enabled below the target budget keeps the open legacy slot",
    policy: '- Review-options: {"post_cap_fix_review":"once"}\n',
    final: "open",
  },
  {
    name: "target disables correction with its cap policy",
    policy: '- Review-options: {"post_cap_fix_review":"once","on_cap":"ask"}\n',
    final: "open",
  },
  {
    name: "target budget is separate from checkout budget",
    policy: '- Review-options: {"post_cap_fix_review":"once","max_rounds":4}\n',
    final: "open",
    rounds: "missing-spend",
  },
  {
    name: "correction stops when there is no complete spend receipt",
    policy: '- Review-options: {"post_cap_fix_review":"once","max_rounds":2}\n',
    final: "absent",
    rounds: "missing-spend",
    marker: "restore the ordinary review that exhausted max_rounds",
  },
  {
    name: "correction replay with a complete spend receipt",
    policy: '- Review-options: {"post_cap_fix_review":"once"}\n',
    final: "absent",
    rounds: "complete",
    exit: 0,
  },
  {
    name: "exclusions remove independent review",
    policy: high,
    extra: ["--exclude-provider", "codex"],
    exit: 2,
    reason: "target needs an independent reviewer",
  },
  {
    name: "below floor after promotion",
    policy: high,
    extra: ["--complexity", "standard"],
    reason: "no reviewer meets the tier",
  },
  { name: "repeated final switch and short form", extra: ["--fi"], final: "open" },
  {
    name: "unsupported revision",
    extra: ["--head", "feature"],
    reason: "select review target needs Python",
  },
  { name: "fresh target promotes and filters", policy: high, marker: "risk promoted" },
  { name: "already high target still filters", policy: high, risk: "high" },
  { name: "stale target only promotes", policy: high, stale: true, marker: "risk promoted" },
  { name: "final without decision", final: "absent" },
  { name: "reserved worker is not verification", final: "reserved" },
  { name: "unclaimed final", final: "open" },
  { name: "final floor", final: "open", floor: true },
  { name: "moved target resolves base", final: "open", moved: true, marker: "review base:" },
  { name: "promoted final records families", final: "open", policy: high },
  { name: "exclusion with range", extra: ["--exclude-provider=claude"] },
];
for (const spec of examples)
  await test("select target " + spec.name, () => fixture((b) => exercise(b, spec)));

for (const target of ["route", "codex"])
  for (const provider of ["route", "codex"])
    for (const final of [false, true])
      for (const exclude of [false, true]) {
        const name = `emergency ${target}:* via ${provider} final=${final} exclude=${exclude}`;
        await test(name, () =>
          fixture((b) =>
            exercise(b, {
              name,
              policy: high,
              risk: "high",
              emergency: { target, provider },
              ...(exclude
                ? {
                    extra: ["--exclude-provider", provider],
                    exit: 2,
                    reason: "target needs an independent reviewer",
                  }
                : {}),
              ...(final ? { final: "open" } : {}),
            }),
          ),
        );
      }
