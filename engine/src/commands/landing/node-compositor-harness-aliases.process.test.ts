// Differential for per-harness provider aliases (`aliases: {<harness>: [...]}`) against the Python
// oracle: land-check (gate, --available, --write-receipt, --operation merge, --status) and
// review-round (Part of #617).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { runReviewRoundCommand } from "../review/review-round-cli.ts";
import { landCheckCmd } from "./entry-p9b.ts";
import {
  appendRow,
  cleanRow,
  git,
  makeAdapter,
  makeRepoFixture,
  runPy,
} from "./node-compositor-fixture.test.ts";

const ORCH = new URL("../../../../skills/agent-orchestration/scripts/orch.py", import.meta.url)
  .pathname;
const TARGET = "github.com/org/demo#7";
const T3 = { T3CODE_THREAD_ID: "t-1" };
const CODEX = { CODEX_THREAD_ID: "c-1" };
const EXPLICIT = { AGENT_ORCHESTRATION_HARNESS: "lab", T3CODE_THREAD_ID: "t-1" };

/** Pool `second` owns the alias `route` in the scopes each case names. */
const pools = (second: string, first = ""): string =>
  `providers:\n  - id: first\n${first}  - id: second\n    aliases: ${second}\n`;

const VALID: readonly (readonly [string, Record<string, string>, string])[] = [
  ["t3 scope", T3, pools("{t3: [route], codex: [spare]}")],
  ["a scope given as one string", T3, pools("{t3: route}")],
  ["another harness's scope is invisible", T3, pools("{codex: [route]}")],
  ["codex scope", CODEX, pools("{codex: [route], t3: [spare]}")],
  ["an explicit harness wins over the thread", EXPLICIT, pools("{lab: [route], t3: [spare]}")],
  [
    "a scope extends another pool's global list",
    T3,
    pools("{t3: [route]}", "    aliases: [own]\n"),
  ],
  [
    "an unknown harness keeps the global list",
    EXPLICIT,
    pools("{t3: [spare]}", "    aliases: [route]\n"),
  ],
  ["unused ambiguous alias", {}, pools("{codex: [route, spare]}", "    aliases: {t3: [spare]}\n")],
  ["unrelated provider ID", {}, pools("{codex: [route]}") + "  - id: other pool\n"],
  ["no harness takes the only scope", {}, pools("{codex: [route]}")],
  ["one alias in two harnesses", T3, pools("{t3: [route]}", "    aliases: {codex: [route]}\n")],
];

function fixture(t: TestContext, queue = false) {
  const fx = makeRepoFixture(
    "## Orchestration\n- Repo-name: demo\n- Land: squash merge\n- Review-options: " +
      JSON.stringify({ cross_family_high_risk: true }) +
      "\n",
  );
  t.after(() => rmSync(fx.dir, { recursive: true, force: true }));
  const { dir, base, head } = fx;
  const catalog = join(dir, "catalog.yaml");
  writeFileSync(
    catalog,
    "models:\n" +
      "  - { id: alpha, family: a, provider: first, rating: 30, scores: { high: 30 } }\n" +
      "  - { id: beta, family: b, provider: second, rating: 90, scores: { high: 90 } }\n",
  );
  const ledger = join(dir, "state", "ledger.jsonl");
  const model = { model: "alpha", family: "a", provider: "first", effort: "high" };
  const range = { repo: "github.com/org/demo", target: TARGET, base, head };
  const read = JSON.stringify({ ...range, base_ref: "main", draft: false, merge_queue: queue });
  const adapter = makeAdapter(
    join(dir, "adapter.py"),
    `op = req["operation"]\nopen(${JSON.stringify(join(dir, "calls"))}, "a").write(op + "\\n")\nif op == "read": print(${JSON.stringify(read)})\nelif op == "status": print('{"status":"not admitted"}')\nelif op == "merge": print(json.dumps({"status":"merged","sha":"${head}"}))\nelse: sys.exit(2)`,
  );
  const fetch = "github.com/org/demo";
  appendRow(ledger, {
    event: "implementation",
    repo: "demo",
    ref: "github.com-org-demo#7",
    ref_identity: {
      version: 1,
      kind: "pr",
      authority: "github.com",
      repo_path: "org/demo",
      item_id: "7",
      proof: { fetch },
    },
    ref_shadow: { source: "history" },
    base,
    head,
    role: "implementer",
    ...model,
  });
  appendRow(ledger, {
    ...cleanRow(TARGET, base, head, "review"),
    ...model,
    author_family: "a",
    implementer: "alpha",
    role: "reviewer",
    relation: "same-family",
  });
  const item = ["--ref", TARGET, "--target", TARGET, "--risk", "high", "--repo-dir", fx.repo];
  const files = ["--assets", fx.assets, "--catalog", catalog, "--ledger", ledger];
  const gate = item.concat("--adapter", adapter, files);
  return { ...fx, ledger, gate, catalog, seed: readFileSync(ledger) };
}
type Fixture = ReturnType<typeof fixture>;

/** Run Python, reset the state folder, run TypeScript, and compare what each printed. */
function same(fx: Fixture, args: readonly string[], env: Record<string, string>) {
  const all = { ...fx.env, ...env, AO_NO_DAEMON: "1" };
  const reset = () => {
    for (const name of readdirSync(join(fx.dir, "state")))
      if (name.startsWith("ledger.jsonl")) rmSync(join(fx.dir, "state", name), { recursive: true });
    writeFileSync(fx.ledger, fx.seed);
    if (args.includes("--write-receipt")) rmSync(join(fx.dir, "state", "receipt"), { force: true });
  };
  reset();
  const expected = runPy(args, fx.repo, all);
  reset();
  const actual = landCheckCmd(args, { cwd: fx.repo, env: all });
  assert.deepEqual(actual, { ...expected, status: "handled" });
  return expected;
}

for (const [name, env, assets] of VALID) {
  void test(`land-check aliases by harness: ${name}`, (t) => {
    const fx = fixture(t);
    writeFileSync(fx.assets, assets);
    const receipt = join(fx.dir, "state", "receipt");
    const args = [...fx.gate, "--available", "first:alpha,route:beta", "--write-receipt", receipt];
    const said = same(fx, args, env).stdout;
    assert.ok(said.includes("family"), said);
  });
}

void test("land-check aliases by harness: receipt, merge and status", (t) => {
  const fx = fixture(t);
  writeFileSync(fx.assets, pools("{t3: [route]}"));
  const receipt = join(fx.dir, "state", "receipt.json");
  const offers = ["--available", "first:alpha"];
  assert.equal(same(fx, [...fx.gate, ...offers, "--write-receipt", receipt], T3).exitCode, 0);
  same(fx, [...fx.gate, "--receipt", receipt, "--operation", "merge"], T3);
  same(fx, [...fx.gate, ...offers, "--operation", "merge"], T3);
  same(fx, [...fx.gate, "--receipt", receipt, "--status"], T3);
});

const INVALID: readonly (readonly [string, string])[] = [
  ["a bad alias", pools("{t3: [bad alias]}")],
  ["a non-string alias", pools("{t3: [5]}")],
  ["a non-list scope", pools("{t3: {a: b}}")],
  ["a bad scope key", pools("{'bad scope': [route]}")],
  ["a bad shape in another scope", pools("{codex: 5}")],
  ["a duplicate provider ID", pools("{t3: [route]}") + "  - id: FIRST\n"],
  ["an alias of two pools", pools("{t3: [route]}", "    aliases: [route]\n")],
  ["an alias naming another pool", pools("{t3: [first]}")],
  ["a harness overlay", pools("{t3: [route]}") + "harnesses: 5\n"],
];

for (const [name, assets] of INVALID) {
  void test(`land-check aliases by harness stops before writing: ${name}`, (t) => {
    const fx = fixture(t);
    writeFileSync(fx.assets, assets);
    const state = () =>
      readdirSync(join(fx.dir, "state")).map((n) => [n, readFileSync(join(fx.dir, "state", n))]);
    const before = state();
    const receipt = join(fx.dir, "state", "receipt");
    const args = [...fx.gate, "--available", "first:alpha,route:beta", "--write-receipt", receipt];
    const run = () => landCheckCmd(args, { cwd: fx.repo, env: { ...fx.env, ...T3 } });
    if (name === "a harness overlay") {
      const result = run();
      assert.equal(result.status, "defer", JSON.stringify(result));
    } else {
      const action =
        name === "a duplicate provider ID"
          ? "merge the provider entries in assets.yaml and keep the most restrictive quota state"
          : "fix provider aliases in assets.yaml so each name identifies one pool";
      const result = run();
      assert.equal(result.status, "handled");
      assert.equal(result.exitCode, 1);
      assert.equal(result.stdout, "");
      assert.ok(result.stderr.startsWith("error: reviewer selection: "));
      assert.deepEqual(result.stderr.split("\n").slice(1), [`action: ${action}`, ""]);
    }
    assert.deepEqual(state(), before);
  });
}

/** Every file under the state folder, lock databases included, with its bytes. */
const stateFiles = (fx: Fixture) =>
  readdirSync(join(fx.dir, "state")).map((n) => [n, readFileSync(join(fx.dir, "state", n))]);

for (const [writer, merger] of [
  ["ts", "python"],
  ["python", "ts"],
] as const) {
  void test(`a ${writer} receipt under the T3 thread merges in ${merger}`, (t) => {
    const fx = fixture(t);
    writeFileSync(fx.assets, pools("{t3: [route]}"));
    const env = { ...fx.env, ...T3, AO_NO_DAEMON: "1" };
    const receipt = join(fx.dir, "state", "receipt.json");
    const run = (engine: string, args: readonly string[]) => {
      if (engine === "python") return runPy(args, fx.repo, env);
      const done = landCheckCmd(args, { cwd: fx.repo, env });
      assert.ok(done.status === "handled", JSON.stringify(done));
      return done;
    };
    const offers = ["--available", "first:alpha", "--write-receipt", receipt];
    const written = run(writer, fx.gate.concat(offers));
    assert.equal(written.exitCode, 0, written.stdout);
    const use = ["--available", "first:alpha", "--receipt", receipt, "--operation", "merge"];
    const merged = run(merger, fx.gate.concat(use));
    assert.equal(merged.exitCode, 0, merged.stdout);
  });
}

void test("an invalid overlay beside per-harness aliases defers before any file or lock", (t) => {
  const fx = fixture(t);
  writeFileSync(fx.assets, pools("{t3: [route]}") + "harnesses: 5\n");
  const before = stateFiles(fx);
  const receipt = join(fx.dir, "state", "receipt");
  const offers = ["--available", "first:alpha", "--write-receipt", receipt];
  const args = fx.gate.concat(offers, "--now", "2026-12-25T11:00:00Z");
  const result = landCheckCmd(args, { cwd: fx.repo, env: { ...fx.env, ...T3 } });
  assert.equal(result.status, "defer", JSON.stringify(result));
  assert.deepEqual(stateFiles(fx), before);
});

void test("--status reads the aliases of --harness before the environment's", (t) => {
  const fx = fixture(t, true);
  writeFileSync(fx.assets, pools("{t3: [route]}"));
  const env = { ...fx.env, ...CODEX, AO_NO_DAEMON: "1" };
  const receipt = join(fx.dir, "state", "receipt.json");
  const offers = ["--available", "first:alpha", "--write-receipt", receipt];
  assert.equal(runPy(fx.gate.concat(offers), fx.repo, env).exitCode, 0);
  writeFileSync(fx.assets, pools("{t3: [first]}"));
  const calls = () => readFileSync(join(fx.dir, "calls"), "utf8");
  const before = calls();
  const args = fx.gate.concat("--receipt", receipt, "--status");
  assert.deepEqual(
    landCheckCmd(["--harness", "t3", "land-check", ...args], { cwd: fx.repo, env }),
    {
      status: "handled",
      exitCode: 1,
      stdout: "",
      stderr:
        "error: reviewer selection: ambiguous provider alias\naction: fix provider aliases in assets.yaml so each name identifies one pool\n",
    },
  );
  assert.equal(calls(), before);
  same(fx, args, CODEX);
});

function roundArgs(fx: Fixture): string[] {
  const item = ["--ref", "item-9", "--result", "clean", "--base", fx.base, "--head", fx.head];
  const who = ["--implementer", "alpha", "--reviewer", "route:beta@high"];
  const files = ["--repo-dir", fx.repo, "--assets", fx.assets, "--catalog", fx.catalog];
  return item.concat("--run-id", "r-9", "--evidence", "unit:passed", who, files);
}
const rows = (path: string): unknown[] =>
  existsSync(path)
    ? readFileSync(path, "utf8")
        .trim()
        .split("\n")
        .map((line) => ({
          ...(JSON.parse(line) as Record<string, unknown>),
          ts: null,
          idempotency_key: null,
        }))
    : [];

for (const [name, env, assets] of VALID) {
  void test(`review-round aliases by harness: ${name}`, (t) => {
    const fx = fixture(t);
    writeFileSync(fx.assets, assets);
    git(fx.repo, ["remote", "remove", "origin"]);
    const all = { ...fx.env, ...env, AO_NO_DAEMON: "1", XDG_STATE_HOME: join(fx.dir, "xdg") };
    const args = [...roundArgs(fx), "--ledger", fx.ledger];
    const python = spawnSync("python3", [ORCH, "review-round", ...args], {
      cwd: fx.repo,
      encoding: "utf8",
      env: { ...all, AO_ENGINE: "python" },
    });
    assert.equal(python.status, 0, python.stdout + python.stderr);
    const expected = rows(fx.ledger);
    writeFileSync(fx.ledger, fx.seed);
    rmSync(join(fx.dir, "xdg"), { recursive: true, force: true });
    const actual = runReviewRoundCommand(args, { cwd: fx.repo, env: all });
    assert.ok(actual.status === "handled", JSON.stringify(actual));
    assert.equal(actual.exitCode, python.status, python.stdout);
    assert.equal(actual.stdout, python.stdout);
    assert.deepEqual(rows(fx.ledger), expected);
  });
}

void test("an explicit harness selects its aliases over the detected harness during review", (t) => {
  const fx = fixture(t);
  writeFileSync(fx.assets, pools("{t3: [route], codex: [spare]}"));
  const args = [
    ...fx.gate,
    "--available",
    "first:alpha,route:beta",
    "--write-receipt",
    join(fx.dir, "state", "receipt"),
  ];
  const expected = runPy(args, fx.repo, { ...fx.env, ...T3, AO_NO_DAEMON: "1" });
  assert.equal(expected.exitCode, 3);
  assert.ok(expected.stdout.includes("family"));
  writeFileSync(fx.ledger, fx.seed);
  const actual = landCheckCmd(["--harness", "t3", "land-check", ...args], {
    cwd: fx.repo,
    env: { ...fx.env, ...CODEX },
  });
  assert.deepEqual(actual, { ...expected, status: "handled" });
});
