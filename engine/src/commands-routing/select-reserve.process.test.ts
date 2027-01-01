// Reserve picks dispatch with pacing advice. Phase advice and short waits
// defer silently before locks or writes. Only a tracked dispatch appends a selection.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import test from "node:test";

import { fixture, pythonSelect, type Box } from "../../tooling/parity/select-journal-fixture.ts";
import { pythonRegex } from "../parity/regex.ts";
import { runSelect } from "./entry.ts";
import { assets, compare, pool, type Case } from "./select-sandbox.process.test.ts";

const opus = "claude:claude-opus-5-5";
const sonnet = "claude:claude-sonnet-5-5";
const sol = "codex:gpt-6-2-sol";
const both = `${opus},${sol}`;
const reviewer = ["--role", "reviewer", "--implementer", "claude-opus-5-5"];
const orchestrator = ["--role", "orchestrator", "--coordination", "0"];
const now = ["--now", "2026-01-01T02:00:00Z"];

const stamp = (hours: number): string =>
  new Date(Date.parse("2026-01-01T02:00:00Z") + hours * 3_600_000).toISOString().slice(0, 19) + "Z";
const window = (used: number, resets: number, label = "5h") =>
  `windows: [{window: ${label}, used_percent: ${used}, resets_at: "${stamp(resets)}", observed_at: "${stamp(-0.1)}"}]`;
const spent = (hours: number) => `exhausted_until: "${stamp(hours)}"`;

const reserve = (...lines: string[]) => pool("claude", "policy: preserve", ...lines);
const reserves = assets(reserve(), pool("codex", "policy: preserve"));
const out = (id: string, ...lines: string[]) =>
  [`  - id: ${id}`, "    status: exhausted", ...lines.map((line) => "    " + line)].join("\n");

function row(name: string, config: string, flags: string[], offers = both, more = {}): Case {
  const args = ["--available", offers, "--complexity", "standard", "--risk", "low"];
  return { name, args: [...args, ...now, ...flags], assets: config, git: true, ...more };
}

const local = (...models: string[]) => ({
  home: { "catalog.local.yaml": ["models:", ...models, ""].join("\n") },
});
const model = (id: string, extra = "") =>
  `  - {id: ${id}, family: openai, cost: normal, rating: estimated, scores: {low: 60, high: 70}${extra}}`;

// A declared premium tier never supplies surplus, even when the resolved tier is default.
const conditional = "service_tier: fast-when-approved";
const near = window(5, 0.4);
const premium = pool("codex", conditional, near);
const premiumReserve = pool("codex", conditional, near, "policy: preserve");
// Phase boundaries suppress the missing-pace note. A pacing preference still defers.
const boundary = ["--phase", "supervise", "--current", "claude:claude-opus-5-5@high"];
const reservePicks: Case[] = [
  row("reserve ladder", reserves, orchestrator),
  row("reserve reviewer missing pace", reserves, reviewer, sonnet + "," + sol, {
    python: "pace unavailable",
  }),
  row("same-family reserve reviewer", assets(reserve()), reviewer, sonnet, {
    python: "action: dispatch",
  }),
  row("independent reserve reviewer", reserves, reviewer, both, {
    python: "action: dispatch",
  }),
  row("a reserve start at a phase boundary", reserves, [...orchestrator, ...boundary]),

  row("reserve premium surplus advisory", assets(reserve(), premiumReserve), []),
  row(
    "reserve premium surplus ordering",
    "preferences: {quota: {pacing: on}}\n" +
      assets(reserve(conditional, near), pool("codex", "policy: preserve")),
    [],
  ),
  row("plain premium surplus", assets(pool("claude"), premium), []),
  row("reviewer premium surplus", assets(pool("claude"), premium), reviewer),
  row("orchestrator premium surplus", assets(pool("claude"), premium), orchestrator),
  row("ordinary surplus remains available", assets(pool("claude"), pool("codex", near)), [], both, {
    python: "projects spare quota",
  }),
  row(
    "a reserve beside another family's short reset",
    assets(reserve(), out("codex", spent(1))),
    [],
  ),
  row("a reserve implementer", assets(reserve()), [], opus),
  row("a reserve among reserves without readings", reserves, [], both, {
    python: "pace unavailable",
  }),
  row(
    "reserves with complete readings",
    assets(reserve(window(10, 3)), pool("codex", "policy: preserve", window(10, 3))),
    [],
  ),
  row("a reserve over pace", assets(reserve(window(90, 4))), ["--complexity", "hard"], opus, {
    python: "over pace",
  }),
  row(
    "a reserve beside an offer that renews later",
    assets(reserve(), out("codex", spent(30))),
    [],
  ),
];
const phased = (name: string, policy: string[], more: object): Case =>
  row(
    name,
    `preferences: {quota: {pacing: advisory}}\n${assets(
      pool("claude", ...policy, window(10, 0.4)),
      pool("codex", ...policy, window(45, 4)),
    )}`,
    [...orchestrator, ...boundary],
    both,
    more,
  );

const deferred: Case[] = [
  row(
    "reserve reviewer near a same-family reset",
    assets(reserve(), out("other", spent(1))),
    reviewer,
    sonnet + ",other:claude-opus-5-5",
    { reason: "a short reset may queue this step" },
  ),
  phased("a reserve pace preference at a phase boundary", ["policy: preserve"], {
    reason: "a pace note at a phase boundary",
    python: "over over-pace",
  }),
  phased("a pace preference at a phase boundary", [], {
    reason: "a pace note at a phase boundary",
    python: "over over-pace",
  }),
  row(
    "a reserve beside a same-family short reset",
    assets(reserve(), out("other", spent(1))),
    [],
    `${opus},other:claude-sonnet-5-5`,
    {
      reason: "a short reset may queue this step",
    },
  ),
];
await compare(reservePicks, deferred);

// Only select can use a manual pool. Leave reset previews and all their effects to Python.
const manualPools: Case[] = [
  row(
    "manual reset peer beside premium surplus",
    assets(pool("claude", "manual_reset: true"), premium),
    [],
  ),
  row(
    "manual reset peer changes surplus ordering",
    "preferences: {quota: {pacing: on}}\n" +
      assets(pool("claude", conditional, near), pool("codex", "manual_reset: true")),
    [],
  ),
  row(
    "avoided exhausted manual reset",
    assets(pool("claude"), out("codex", "manual_reset: true", "policy: avoid")),
    [],
  ),
  row(
    "metered exhausted manual reset",
    assets(pool("claude"), out("codex", "manual_reset: true", "pay_per_use: true")),
    [],
  ),
  row("a manual reset pool in use", assets(pool("claude", "manual_reset: true")), [], opus),
  row(
    "a manual reset pool reviews",
    assets(pool("claude"), pool("codex", "manual_reset: true")),
    reviewer,
  ),
  row(
    "a manual reset pool that may not review",
    assets(pool("claude", "manual_reset: true"), pool("codex")),
    reviewer,
  ),
  row(
    "a manual reset orchestrator",
    assets(pool("claude", "manual_reset: true"), pool("codex")),
    orchestrator,
  ),
  row("a manual reset switched off", assets(pool("claude", "manual_reset: false")), [], opus),
];
await compare(manualPools, [
  row(
    "an exhausted manual reset pool",
    assets(pool("claude"), out("codex", "manual_reset: true")),
    [],
    both,
    {
      reason: "a manual reset may be offered",
    },
  ),
  row(
    "a spent manual reset group",
    assets(
      pool("claude"),
      pool(
        "codex",
        "manual_reset: true",
        "groups: [{name: sol, models: [gpt-6-2-sol], status: exhausted}]",
      ),
    ),
    reviewer,
    both,
    { reason: "a manual reset may be offered" },
  ),
]);

// Resolve one pooled spelling. Never reorder quota notes or record a guess between routes.
/** Two routes to one model tie; Python prefers the exact one in its notes and record. */
const qualified = "codex:openai/gpt-6-2-sol";
const twoRoutes = (name: string, flags: string[], offers: string, more = {}): Case =>
  row(name, assets(pool("claude"), pool("codex", window(80, 3))), flags, offers, {
    reason: "two routes to one model",
    ...more,
  });

const routes: Case[] = [
  row("a routed catalog spelling reviews", assets(pool("claude"), pool("codex")), reviewer, both, {
    ...local(model("local-routed", ', aliases: ["vendor/local-routed:free"]')),
  }),
  row(
    "a routed candidate reviews",
    assets(pool("claude"), pool("codex")),
    reviewer,
    `${opus},codex:local-routed`,
    local(model("local-routed", ', aliases: ["vendor/local-routed:free"]')),
  ),
  row("one qualified route", assets(pool("codex")), [], qualified),
];
await compare(routes, [
  row(
    "a vendor-qualified route without a pool",
    assets(pool("codex")),
    [],
    `${sol},mystery:vendor/claude-opus-5-5`,
    { python: "vendor-qualified route requires a pool" },
  ),
  ...[reviewer, orchestrator].map((role) =>
    row(
      `a vendor-qualified route without a pool: ${role[1]}`,
      assets(pool("codex")),
      role,
      `${sol},mystery:vendor/claude-opus-5-5`,
    ),
  ),
  row("an ambiguous alias", assets(pool("codex")), [], `${sol},codex:twin`, {
    ...local(model("twin-a", ", aliases: [twin]"), model("twin-b", ", aliases: [twin]")),
    python: "ambiguous catalog model",
  }),
  twoRoutes(
    "two routes over pace, the qualified one first",
    [...reviewer, "--complexity", "hard"],
    `${qualified},${sol}`,
    { python: `${sol}, ${qualified}` },
  ),
  twoRoutes("two routes implement", [], `${qualified},${sol}`),
  twoRoutes("two routes orchestrate", orchestrator, `${qualified},${sol}`),
  twoRoutes(
    "two routes beside the winner",
    reviewer,
    `claude:anthropic/claude-sonnet-5-5,${sonnet},${sol}`,
  ),
]);

const manualReserve = assets(reserve("manual_reset: true"), pool("codex", "policy: preserve"));
await compare(
  [
    row("manual reserve with a single routed peer", manualReserve, [], opus + "," + qualified),
    row(
      "manual reserve reviewer with a routed peer",
      manualReserve,
      reviewer,
      opus + "," + qualified,
      { python: "action: dispatch" },
    ),
  ],
  [
    row("two routes to a manual reserve", manualReserve, [], qualified + "," + sol, {
      reason: "two routes to one model",
    }),
  ],
);

const conditionalGrants = (ids: string[]) =>
  "preferences:\n  approved_emergency:\n" +
  ids.map((id) => `    - {target: ${id}@max, when: {risk: [high]}}\n`).join("");
const blocked = [
  "claude-sonnet-5-5",
  "gemini-pro-orchestrator-neon",
  "gpt-6-1-terra",
  "gemini-4-neon",
  "gemini-4-hydrogen",
  "gemini-4-argon",
  "claude-opus-5-6",
  "claude-sonnet-5-6",
  "claude-haiku-5-5",
  "gpt-6-3-astra",
  "gpt-6-2-astra",
];
const grantCase = (name: string, ids: string[], peer: string, role = reviewer) =>
  row(
    "reserve grant " + name,
    assets(pool("codex", "policy: preserve"), peer) + conditionalGrants(ids.toReversed()),
    role,
    [sol, ...ids.map((id) => "other:" + id)].join(","),
    {
      python: ids.length > 10 ? "… 1 more (rerun with --full)" : `grant for ${ids[0]}@max skipped:`,
    },
  );
const avoided = pool("other", "policy: avoid");
await compare(
  [
    grantCase("other family", ["claude-sonnet-5-5"], out("other", spent(3))),
    grantCase("avoid", ["claude-sonnet-5-5"], avoided),
    grantCase("metered", ["claude-sonnet-5-5"], pool("other", "pay_per_use: true")),
    grantCase("coordinator", ["gemini-pro-orchestrator-neon"], pool("other")),
    grantCase("same family exhausted", ["gpt-6-1-terra"], out("other", spent(3))),
    grantCase("implementer", blocked.slice(0, 3), avoided, []),
    grantCase("at cap", blocked.slice(0, 10), avoided),
    grantCase("past cap", blocked, avoided),
    grantCase("implementer past cap", blocked, avoided, []),
  ],
  [],
);

/** Only the idempotency key varies with a fixed run and clock. */
function answered(box: Box, stdout: string) {
  const written = readFileSync(box.ledger, "utf8").replaceAll(
    pythonRegex('"idempotency_key":"[0-9a-f]{32}"', "g"),
    '"idempotency_key":"generated"',
  );
  return { stdout, written };
}

for (const role of [["--role", "implementer"], reviewer])
  for (const capped of [false, true])
    await test(`tracked reserve pick: ${role.join(" ")} capped=${capped}`, () =>
      fixture((box) => {
        const spec = capped
          ? grantCase("tracked", blocked, avoided, role)
          : row("tracked", reserves, role, sonnet + "," + sol, { python: "pace unavailable" });
        const args = [...spec.args, "--ref", "item-7", "--run-id", "test-run"];
        const config = spec.assets ?? "";
        writeFileSync(box.env.assetsPath, config);
        const native = runSelect(args, box.env);
        assert.equal(native.kind, "handled", JSON.stringify(native));
        const mine = answered(box, native.stdout);
        fixture((other) => {
          writeFileSync(other.env.assetsPath, config);
          const oracle = pythonSelect(other, args);
          assert.equal(native.stderr, oracle.stderr);
          assert.equal(native.exitCode, oracle.status, oracle.stdout + oracle.stderr);
          assert.ok(oracle.stdout.includes(spec.python ?? ""), oracle.stdout);
          assert.deepEqual(mine, answered(other, oracle.stdout));
        });
      }));

/** The record would hold the routes in Python's order, so nothing is written here. */
for (const role of [["--role", "implementer"], reviewer])
  await test(`tracked two routes: ${role.join(" ")}`, () =>
    fixture((box) => {
      const offers = `claude:anthropic/claude-sonnet-5-5,${sonnet},${sol}`;
      const args = ["--available", offers, "--complexity", "standard", "--risk", "low", ...role];
      args.push("--ref", "item-7", "--run-id", "auto");
      writeFileSync(box.env.assetsPath, assets(pool("claude"), pool("codex")));
      const before = readFileSync(box.ledger, "utf8");
      const native = runSelect(args, box.env);
      assert.equal(
        native.kind === "defer" ? native.reason : native.kind,
        "two routes to one model",
      );
      assert.equal(readFileSync(box.ledger, "utf8"), before);
    }));

await test("a tracked short reset leaves the follow-up and lock to Python", () =>
  fixture((box) => {
    const config = assets(pool("codex", "policy: preserve"), out("other", spent(1.5)));
    writeFileSync(box.env.assetsPath, config);
    const args = [
      ...reviewer,
      ...now,
      "--complexity",
      "standard",
      "--risk",
      "low",
      "--ref",
      "item-7",
      "--run-id",
      "retry",
      "--available",
      sol + ",other:gpt-6-1-terra",
    ];
    const result = runSelect(args, {
      ...box.env,
      selectHooks: { beforeLock: () => assert.fail("locked before deferral") },
    });
    assert.deepEqual(result, { kind: "defer", reason: "a short reset may queue this step" });
    assert.equal(readFileSync(box.ledger, "utf8"), "");
    assert.equal(readFileSync(box.env.assetsPath, "utf8"), config);
    const oracle = pythonSelect(box, args);
    assert.equal(oracle.status, 0, oracle.stdout + oracle.stderr);
    assert.ok(oracle.stdout.includes("queue only this step"), oracle.stdout);
    assert.ok(readFileSync(box.env.assetsPath, "utf8").includes("followups:"));
  }));
