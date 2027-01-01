// Differential parity of `check` on a host with a `catalog.local.yaml`: generated local catalogs
// must either match `python3 -I orch.py check` byte for byte or defer.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../../tooling/process-timeout.fixture.ts";
import { runOrchPython } from "../../../tooling/python-oracle-worker.ts";
import { runOpsCommand } from "./entry.ts";

const root = new URL("../../../../", import.meta.url).pathname;
const shippedCatalog = readFileSync(join(root, "skills/agent-orchestration/catalog.yaml"), "utf8");
// Before the shipped indexes go stale.
const env = (dir: string): Record<string, string> => ({
  HOME: dir,
  PATH: process.env.PATH ?? "/usr/bin:/bin",
});

type Run = { status: string; stdout?: string };

/** Runs both and asserts that a handled answer is Python's. */
function compare(local: string | undefined, args: string[] = [], assets = ""): Run {
  const dir = mkdtempSync(join(tmpdir(), "check-local-"));
  try {
    writeFileSync(join(dir, "a.yaml"), assets);
    if (local !== undefined) writeFileSync(join(dir, "catalog.local.yaml"), local);
    const argv = ["--assets", "a.yaml", ...args];
    const port = runOpsCommand("check", argv, { cwd: dir, env: env(dir) });
    if (port.status === "defer") return port;
    const run = runOrchPython(["check", ...argv], {
      cwd: dir,
      env: { ...env(dir), _AO_HANDED_OFF: "1" },
      timeoutMs: PROCESS_HANG_TIMEOUT_MS,
    });
    assert.deepEqual(
      port,
      { status: "handled", exitCode: run.status, stdout: run.stdout, stderr: run.stderr },
      local,
    );
    return port;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const model = (
  id: string,
  extra = "",
  rating = "rated, scores: {low: 30.5, high: 41.5}, source: aa-v5",
): string =>
  `  - {id: ${id}, name: ${id} name, family: acme, cost: normal, rating: ${rating}${extra}}\n`;
const models = (...rows: string[]): string => `models:\n${rows.join("")}`;
const EXCLUDED = "excluded from same-family review";

const handled: [string, string, string?, string[]?][] = [
  ["an empty file", ""],
  ["only a comment", "# nothing yet\n"],
  ["every bundled model restated", shippedCatalog.slice(shippedCatalog.indexOf("index_versions:"))],
  ["an added model", models(model("acme-one")), EXCLUDED],
  ["two added models", models(model("acme-one"), model("acme-two")), "2 local entries"],
  ["a confirmed model", models(model("zed-one", ", review_distinct: true"))],
  ["an explicit refusal to vouch", models(model("zed-one", ", review_distinct: false")), EXCLUDED],
  ["aliases", models(model("acme-one", ", aliases: [Acme One, acme-1]")), EXCLUDED],
  ["an estimate", models(model("acme-one", "", "estimated, scores: {high: 40}")), EXCLUDED],
  ["an unrated entry", models(model("acme-one", "", "unrated")), EXCLUDED],
  ["an emergency effort", `emergency_efforts: [turbo]\n${models(model("acme-one"))}`, EXCLUDED],
  [
    "a new index",
    `index_versions:\n  mine: {name: "Mine, v1", url: "https://example.invalid/", retrieved: ${today()}}\n` +
      models(model("acme-one", "", "rated, scores: {high: 40}, source: mine")),
    EXCLUDED,
  ],
  [
    "an override of a bundled entry",
    models(
      "  - id: claude-haiku-5-5\n    name: Claude Haiku 5.5\n    family: anthropic\n" +
        "    context_window: 200000\n    cost: cheap\n    rating: rated\n" +
        "    scores: {low: 18.62}\n    source: aa-v5.0.1\n",
    ),
  ],
  [
    "lineage",
    models(model("acme-two", ", replaces: acme-one"), model("acme-one", ", replaces: gpt-6-luna")),
    "note: catalog lineage: acme-one replaces gpt-6-luna, acme-two replaces acme-one",
  ],
  [
    "lineage, --full",
    models(model("acme-two", ", replaces: acme-one"), model("acme-one")),
    "[note] catalog lineage: acme-two replaces acme-one",
    ["--full"],
  ],
  [
    "lineage past the cap",
    models(
      ...Array.from({ length: 12 }, (_, at) => model(`m${String(at)}x`, ", replaces: gpt-6-luna")),
    ),
    "… 2 more (rerun with --full)",
  ],
  [
    "priced metered model",
    models(
      model(
        "acme-one",
        ", pay_per_use: true, usage_usd_per_million: {uncached_input_tokens: 1.5, cached_input_tokens: 0, output_tokens: 7}",
      ),
    ),
    EXCLUDED,
  ],
  [
    "coordinator override",
    models(model("gemini-pro-orchestrator-neon", ", coordinator: false", "unrated")),
    "coordinator override ignored",
  ],
  [
    "metered without prices",
    models(model("a", ", pay_per_use: true")),
    "pay_per_use model a lacks",
  ],
  [
    "stale index",
    "index_versions:\n  aa-v5: {retrieved: 2001-01-01}\n" + models(model("a")),
    "active model(s)",
  ],
  [
    "index without a date",
    "index_versions:\n  aa-v5: {name: x}\n" + models(model("a")),
    "lacks a valid retrieved",
  ],
  [
    "overlapping confirmed id",
    models(model("claude-opus-5", ", review_distinct: true").replace("acme", "anthropic")),
    "overlapping IDs or aliases",
  ],
  [
    "routed confirmed id",
    models(model('"a/b"', ", review_distinct: true")),
    "review_distinct ignored",
  ],
  ["routed refusal", models(model('"a/b"', ", review_distinct: false")), "review_distinct ignored"],
  [
    "text review_distinct",
    models(model("a", ", review_distinct: yes")),
    "non-boolean review_distinct",
  ],
  [
    "offered independent models",
    models(model("amber"), model("quartz")),
    "if amber is a different model",
    ["--available", "a:amber,a:quartz"],
  ],
  ["a routed local id", models(model('"vendor:acme"')), EXCLUDED],
];

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

for (const [name, local, expected, args] of handled)
  await test(`local catalog: ${name}`, () => {
    const port = compare(local, args);
    assert.equal(port.status, "handled", JSON.stringify(port));
    if (typeof expected === "string")
      assert.ok((port.stdout ?? "").includes(expected), port.stdout);
  });

const deferred: [string, string][] = [
  ["not a mapping", "- a\n"],
  ["unknown section", "quirks: {codex: {fast_quota_multiplier: 2}}\n"],
  ["refusal patterns", "refusal_patterns: {claude: [a]}\n"],
  ["models not a list", "models: {a: b}\n"],
  ["model not a map", "models:\n  - x\n"],
  ["a partial override", "models:\n  - {id: gpt-6-luna, cost: cheap}\n"],
  ["missing name", "models:\n  - {id: a, family: a, cost: normal, rating: unrated}\n"],
  ["bad cost", models("  - {id: a, name: a, family: a, cost: free, rating: unrated}\n")],
  ["unknown source", models(model("a", "", "rated, scores: {high: 1}, source: nope"))],
  ["rated without scores", models(model("a", "", "rated, source: aa-v5"))],
  ["text estimate", models(model("a", "", "estimated, scores: {high: x}"))],
  ["empty aliases", models(model("a", ", aliases: []"))],
  ["non-ASCII alias", models(model("a", ", aliases: [café]"))],
  ["zero context window", models(model("a", ", context_window: 0"))],
  ["impossible epoch", models(model("a", ", prior_epoch: 2026-02-30"))],
  ["coordinator text", models(model("a", ", coordinator: yes"))],
  ["replaces itself", models(model("a", ", replaces: A"))],
  ["replaces nothing", models(model("a", ", replaces: nope"))],
  ["replaces cycle", models(model("a", ", replaces: b"), model("b", ", replaces: a"))],
  ["repeated local id", models(model("a"), model("A"))],
  ["bare YAML anchor", "models: &m []\n"],
];

for (const [name, local] of deferred)
  await test(`local catalog defers: ${name}`, () => {
    const port = compare(local);
    assert.equal(port.status, "defer", JSON.stringify(port));
  });

await test("local catalog: assets name the added model", () => {
  const assets = "providers:\n  - {id: p, model_efforts: {Acme One: [low]}}\n";
  const port = compare(models(model("acme-one", ", aliases: [Acme One]")), [], assets);
  assert.equal(port.status, "handled", JSON.stringify(port));
});

await test("local catalog: an alias that makes a pool ambiguous defers", () => {
  const assets = "providers:\n  - {id: p, model_efforts: {Gemini Neon: [low]}}\n";
  const port = compare(models(model("a", ", aliases: [Gemini Neon]")), [], assets);
  assert.equal(port.status, "defer", JSON.stringify(port));
});

await test("local catalog beside a path that goes through a link", () => {
  const dir = mkdtempSync(join(tmpdir(), "check-local-"));
  try {
    mkdirSync(join(dir, "real/deep"), { recursive: true });
    symlinkSync(join(dir, "real/deep"), join(dir, "link"));
    writeFileSync(join(dir, "real/a.yaml"), "");
    writeFileSync(join(dir, "catalog.local.yaml"), models(model("acme-one")));
    const argv = ["--assets", "link/../a.yaml"];
    const port = runOpsCommand("check", argv, { cwd: dir, env: env(dir) });
    const run = runOrchPython(["check", ...argv], {
      cwd: dir,
      env: { ...env(dir), _AO_HANDED_OFF: "1" },
      timeoutMs: PROCESS_HANG_TIMEOUT_MS,
    });
    assert.ok(port.status === "handled" && port.stdout === run.stdout, JSON.stringify(port));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A seeded generator: every run sees the same catalogs. */
function generator(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 48_271) % 2_147_483_647;
    return state / 2_147_483_647;
  };
}

const POOL: Record<string, string[]> = {
  id: [
    "acme-one",
    "acme-two",
    "gpt-6-luna",
    "claude-opus-5-5",
    "Claude-Haiku-5-5",
    "x:y",
    "claude-opus-5",
  ],
  name: ["Acme One", "Claude Opus 5.5", "us.acme", '"Acme (two)"'],
  family: ["acme", "anthropic", "openai", "Google"],
  cost: ["cheap", "normal", "expensive", "emergency"],
  rating: ["rated", "rated", "estimated", "unrated"],
  scores: ["{low: 1.5}", "{high: 40, max: 55.5}", "{}"],
  source: ["aa-v5", "aa-v5.0.1", "nope"],
  aliases: ["[Acme One]", "[gpt-6-luna]", "[acme, other-name]", "null"],
  context_window: ["128000", "-1"],
  replaces: ["gpt-6-luna", "acme-one", "claude-haiku-5-5"],
  review_distinct: ["true", "false"],
  coordinator: ["true", "false"],
  service_tiers: ["[default, fast]", "[slow]"],
  prior_epoch: ["2026-01-02"],
  notes: ['"free text: with [brackets]"'],
  strengths: ["[general-coding]"],
};
const ALWAYS = new Set(["id", "name", "family", "cost", "rating"]);

function random(next: () => number): string {
  const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)] as T;
  const rows = Array.from({ length: 1 + Math.floor(next() * 2) }, () => {
    const fields = Object.entries(POOL)
      .filter(
        ([key]) =>
          next() < (ALWAYS.has(key) ? 0.99 : key === "scores" || key === "source" ? 0.8 : 0.12),
      )
      .map(([key, values]) => `    ${key}: ${pick(values)}\n`);
    return `  - ${fields.join("").trimStart()}`;
  });
  return `models:\n${rows.join("")}`;
}

await test("local catalog: generated catalogs", { timeout: 600_000 }, () => {
  const next = generator(617);
  let answered = 0;
  for (let at = 0; at < 600; at++) {
    const port = compare(random(next), at % 3 === 0 ? ["--full"] : []);
    if (port.status === "handled") answered++;
  }
  assert.ok(answered > 80, `only ${String(answered)} of 600 answered`);
});
