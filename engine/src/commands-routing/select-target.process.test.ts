import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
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
import { testCliEntry } from "../../tooling/test-cli-entry.ts";
import { pythonRegex } from "../parity/regex.ts";
import { invocation } from "../slice-router/wire-root.ts";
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
  lead?: string[];
  cli?: "keyed" | "native";
  policy?: string;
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
  rounds?: "missing-spend" | "complete" | "mixed";
  spelling?: "uppercase" | "base-only" | "head-only";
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
  if (spec.path !== undefined) mkdirSync(dirname(join(b.work, spec.path)), { recursive: true });
  const fork = commit("other", "work");
  const head = commit(spec.path ?? "src/code", "change");
  git(b, "checkout", "-q", "--detach", first);
  const tip = spec.moved === true ? commit("target", "new") : first;
  git(b, "checkout", "-q", "feature");
  git(b, "update-ref", "refs/remotes/origin/main", tip);
  git(b, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  return { base: spec.stale === true ? fork : tip, head };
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
function initialLedger(spec: Example, base: string, head: string) {
  const { ref_identity } = provenRound(0);
  const cap = {
    event: "review-cap",
    ref,
    repo: "orchard",
    ref_identity,
    decision: "final-review",
    ...(spec.final === "reserved" ? { worker_run: "claimed" } : {}),
  };
  const rounds =
    spec.rounds === undefined
      ? ""
      : [0, 1, 2]
          .map((index) => {
            const full = spec.rounds === "complete" || (spec.rounds === "mixed" && index === 2);
            return jsonLine(
              provenRound(
                index,
                7,
                undefined,
                full ? { base, head, implementer: "claude-opus-5-5" } : {},
              ),
            );
          })
          .join("");
  return rounds + (spec.final && spec.final !== "absent" ? jsonLine(cap) : "");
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
function checkAnswer(b: Box, spec: Example, args: string[], head: string, start: string) {
  const p = pythonSelect(b, args, spec.cached, spec.lead);
  assert.equal(
    p.status,
    spec.exit ?? (spec.final === "reserved" || spec.final === "absent" ? 3 : 0),
    p.stdout + p.stderr,
  );
  if (spec.marker !== undefined) assert.ok(p.stdout.includes(spec.marker), p.stdout);
  const bytes = stableLedger(b, start);
  const expected = taken(b, start, { exit: p.status, stdout: p.stdout, stderr: p.stderr });
  checkEmergency(spec, expected);
  if (spec.race === true)
    b.env.selectHooks = {
      beforeLock: () => git(b, "update-ref", "refs/remotes/origin/main", head),
    };
  if (spec.reason !== undefined && spec.race !== true)
    b.env.selectHooks = { beforeLock: () => assert.fail("deferred after lock admission") };
  const call = invocation([...(spec.lead ?? []), "select", ...args], b.env.env);
  if (spec.cli !== undefined) {
    const child = spawnSync(process.execPath, [testCliEntry(), ...call.harnessArgv, ...call.argv], {
      encoding: "utf8",
      cwd: b.work,
      timeout: 30000,
      env: {
        ...b.env.env,
        AO_ENGINE: "ts",
        AO_ALLOW_PYTHON: "0",
      },
    });
    assert.ifError(child.error);
    assert.deepEqual(
      taken(b, start, { exit: child.status, stdout: child.stdout, stderr: child.stderr }),
      expected,
    );
    return;
  }
  const result = runSelect(args, { ...b.env, ...call });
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
  if (expected.rows.length === 2) {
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
  const { base, head } = checkout(b, spec);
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
  if (spec.extra?.includes("--assets") === true) {
    writeFileSync(join(b.work, "alt.yaml"), readFileSync(b.env.assetsPath));
    b.ledger = join(b.work, "ledger.jsonl");
    b.env.env = { ...b.env.env, _AO_HANDED_OFF: "1" };
  }
  const start = initialLedger(spec, base, head);
  writeFileSync(b.ledger, start);
  const args = argumentsFor(b, spec, base, head);
  checkAnswer(b, spec, args, head, start);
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
const correction = '- Review-options: {"post_cap_fix_review":"once"}\n';
const scoped =
  '- High risk: src/**\n- Review-options: {"by_harness":{"t3":{"cross_family_high_risk":true}}}\n';
const examples: Example[] = [
  {
    name: "explicit assets in final binding",
    final: "open",
    extra: ["--assets", "alt.yaml"],
    marker: "--assets alt.yaml --base",
  },
  {
    name: "explicit assets in cap hold",
    final: "absent",
    extra: ["--assets", "alt.yaml"],
    marker: "--assets alt.yaml",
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
  { name: "implicit base", spelling: "head-only", policy: high, marker: "risk promoted" },
  { name: "HEAD base", extra: ["--base", "HEAD"], policy: high, marker: "risk promoted" },
  { name: "explicit empty base", extra: ["--base="], reason: "select review target needs Python" },
  { name: "implicit HEAD", spelling: "base-only", policy: high, marker: "risk promoted" },
  { name: "HEAD range", extra: ["--head", "HEAD"], policy: high, marker: "risk promoted" },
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
  { name: "inactive scope", policy: scoped.replace("t3", "other") },
  {
    name: "scoped override false",
    policy:
      '- High risk: src/**\n- Review-options: {"cross_family_high_risk":true,"by_harness":{"t3":{"cross_family_high_risk":false}}}\n',
    extra: [
      "--implementer",
      "claude-sonnet-5-5",
      "--available",
      "claude:claude-opus-5-5,codex:gpt-6-2-sol",
      "--exclude-provider",
      "codex",
    ],
    marker: "risk promoted",
  },
  {
    name: "invalid scope",
    policy: scoped.replace("true", "1"),
    reason: "unresolved review target",
  },
  {
    name: "scoped correction below budget",
    policy: scoped.replace('{"by_harness"', '{"post_cap_fix_review":"once","by_harness"'),
    final: "open",
    marker: "risk promoted",
  },
  {
    name: "scoped correction",
    policy: scoped.replace('{"by_harness"', '{"post_cap_fix_review":"once","by_harness"'),
    rounds: "complete",
    final: "absent",
    exit: 0,
    marker: "risk promoted",
  },
  {
    name: "mixed receipts miss the first charged limit",
    policy: '- Review-options: {"post_cap_fix_review":"once","max_rounds":2}\n',
    rounds: "mixed",
    final: "absent",
    marker: "restore the ordinary review",
  },
  {
    name: "cached final review",
    final: "open",
    cached: true,
    marker: "orch.py --harness claude dispatch-check --final-review",
  },
  { name: "ordinary range" },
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

for (const lead of [[], ["--harness=demo"]]) {
  for (const final of ["open", "absent"] as const) {
    const marker =
      "orch.py " +
      (lead.length ? "--harness demo " : "") +
      (final === "open" ? "dispatch-check" : "review-round --cap");
    await test(`harness action ${final} ${lead.join(" ") || "unprefixed"}`, () =>
      fixture((b) => exercise(b, { name: final, final, lead, marker })));
  }
}

for (const cli of ["keyed", "native"] as const) {
  await test(`harness action cap via CLI ${cli}`, () =>
    fixture((b) =>
      exercise(b, {
        name: cli,
        cli,
        final: "absent",
        lead: ["--harness=demo"],
        extra: cli === "keyed" ? ["--idempotency-key", "cap-hold"] : [],
        marker: "orch.py --harness demo review-round --cap",
      }),
    ));
}

const lanes = '- Retro lanes: {"default":"reviewed-pr"}\n';
const policyForms: Example[] = [
  { name: "quoted retro command", policy: lanes + `- Retro land: tool "two words" 'arg'\n` },
  {
    name: "outer backticks and escapes in retro command",
    policy: lanes + '- Retro land: `  tool two\\ words "one\\"two"  `\n',
  },
  {
    name: "empty retro executable",
    policy: lanes + `- Retro land: '' tool\n`,
    marker: "the target policy is invalid",
    reason: "unresolved review target",
  },
  {
    name: "unclosed retro quote",
    policy: lanes + `- Retro land: tool "oops\n`,
    marker: "the target policy is invalid",
    reason: "unresolved review target",
  },
  {
    name: "trailing retro escape",
    policy: lanes + "- Retro land: tool " + "\\" + "\n",
    marker: "the target policy is invalid",
    reason: "unresolved review target",
  },
  {
    name: "nonprintable retro argument",
    policy: lanes + "- Retro land: tool a\tb\n",
    marker: "the target policy is invalid",
    reason: "unresolved review target",
  },
  {
    name: "auto-activating high risk promotes workflow change",
    policy: high.replace("src/**", "class:auto-activating"),
    path: ".github/workflows/job.yml",
    marker: "risk promoted",
  },
  {
    name: "auto-activating alias leaves risk unchanged",
    policy: high.replace("src/**", "class: auto_activation"),
  },
  {
    name: "high risk character class promotes",
    policy: lanes + high.replace("src/**", "src/[a-z]*"),
    marker: "risk promoted",
  },
  {
    name: "high risk leading dot promotes",
    policy: lanes + high.replace("src/**", "./src/**"),
    marker: "risk promoted",
  },
  {
    name: "invalid high risk class range with retro lanes",
    policy: lanes + high.replace("src/**", "src/[z-a]*"),
    marker: "the target policy is invalid",
    reason: "unresolved review target",
  },
  {
    name: "invalid high risk item alongside valid rules",
    policy: high.replace("src/**", "src/**; class:; ../escape"),
    marker: "the target policy is invalid",
    reason: "unresolved review target",
  },
];
for (const spec of policyForms)
  await test("select target " + spec.name, () =>
    fixture((b) => {
      if (spec.reason !== undefined)
        b.env.selectHooks = { beforeLock: () => assert.fail("defer took a lock") };
      exercise(b, spec);
    }),
  );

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
