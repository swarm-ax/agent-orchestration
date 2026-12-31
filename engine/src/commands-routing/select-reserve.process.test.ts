// Reserve picks, manual-reset pools, model identity and routes, against the real orch.py.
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

const measured = {
  home: {
    "ledger.jsonl": ["claude:claude-opus-5-5", "codex:gpt-6-2-sol"]
      .flatMap((route) => {
        const [provider = "", id = ""] = route.split(":");
        return Array.from({ length: 5 }, (_, i) => {
          const base = { ts: "2026-01-01T01:00:00Z", repo: "demo", ref: provider + String(i) };
          return [
            {
              ...base,
              event: "select",
              provider,
              model: id,
              effort: "low",
              complexity: "standard",
            },
            ...Array.from({ length: provider === "codex" ? 1 : 2 }, (_round, j) => ({
              ...base,
              event: "review-round",
              role: "reviewer",
              run_id: provider + String(i) + String(j),
            })),
            { ...base, event: "complete", outcome: "ok" },
          ];
        }).flat();
      })
      .map((entry) => JSON.stringify(entry) + "\n")
      .join(""),
  },
};

const ranked: Case[] = [
  row(
    "a reserve beside another family's short reset",
    assets(reserve(), out("codex", spent(1))),
    [],
  ),
  row("a reserve implementer", assets(reserve()), [], opus),
  row("a reserve among reserves without readings", reserves, [], both, {
    python: "pace unavailable",
  }),
  row("a reserve reviewer", reserves, reviewer, both, { python: "pace unavailable" }),
  row("a reserve orchestrator", reserves, orchestrator, both, { python: "pace unavailable" }),
  row("a lone reserve orchestrator", assets(reserve()), orchestrator, opus),
  row(
    "a reserve orchestrator with a pace note and spare quota",
    `preferences: {quota: {pacing: advisory}}\n${assets(reserve(window(10, 0.4)), pool("codex", "policy: preserve"))}`,
    orchestrator,
    both,
    { python: "projects spare quota" },
  ),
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
  row(
    "an unknown implementer",
    assets(pool("claude"), pool("codex")),
    ["--role", "reviewer", "--implementer", "nobody-9"],
    both,
    { python: "model is not in catalog" },
  ),
  row("measured cost orders the implementer", assets(pool("claude"), pool("codex")), [], both, {
    ...measured,
    env: { AO_LEDGER_CACHE: "0" },
  }),
  ...(
    [
      [62.25, "62.2%"],
      [62.75, "62.8%"],
      [62.35, "62.4%"],
    ] as const
  ).map(([used, shown]) =>
    row(
      `a pace tie at ${used}`,
      assets(pool("claude", window(used, 4))),
      ["--complexity", "hard"],
      `${opus},${sonnet}`,
      { python: shown },
    ),
  ),
];

/** Python prints a pace note at a phase boundary too; the ladder's note order there is not ported. */
const boundary = ["--phase", "supervise", "--current", "claude:claude-opus-5-5@high"];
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

/** Two routes to one model tie; Python prefers the exact one in its notes and record. */
const qualified = "codex:openai/gpt-6-2-sol";
const twoRoutes = (name: string, flags: string[], offers: string, more = {}): Case =>
  row(name, assets(pool("claude"), pool("codex", window(80, 3))), flags, offers, {
    reason: "two routes to one model",
    ...more,
  });

const deferred: Case[] = [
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
  phased("a reserve pace preference at a phase boundary", ["policy: preserve"], {
    reason: "a pace note at a phase boundary",
    python: "over over-pace",
  }),
  row("a reserve start at a phase boundary", reserves, [...orchestrator, ...boundary], both, {
    reason: "a reserve pick",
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
];

await compare(ranked, deferred);

const HEX = pythonRegex(String.raw`\b[0-9a-f]{32}\b`, "g");

/** The answer and the appended row, without the values each run draws. */
function answered(box: Box, stdout: string) {
  const line = readFileSync(box.ledger, "utf8").trim().split("\n").at(-1) ?? "";
  const written = JSON.parse(line) as Record<string, unknown>;
  for (const key of ["ts", "idempotency_key", "host_id", "run_id"]) delete written[key];
  return { stdout: stdout.replaceAll(HEX, "<id>"), written };
}

const pools = assets(
  reserve(),
  pool("codex", "policy: preserve"),
  pool("gm", "manual_reset: true"),
);
for (const role of [["--role", "implementer"], reviewer])
  await test(`tracked reserve pick: ${role.join(" ")}`, () =>
    fixture((box) => {
      const args = ["--available", both, "--complexity", "standard", "--risk", "low", ...role];
      args.push("--ref", "item-7", "--run-id", "auto");
      writeFileSync(box.env.assetsPath, pools);
      const native = runSelect(args, box.env);
      assert.equal(native.kind, "handled", JSON.stringify(native));
      const mine = answered(box, native.stdout);
      fixture((other) => {
        writeFileSync(other.env.assetsPath, pools);
        const oracle = pythonSelect(other, args);
        assert.equal(native.exitCode, oracle.status, oracle.stdout + oracle.stderr);
        assert.ok(oracle.stdout.includes("pace unavailable"), oracle.stdout);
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
