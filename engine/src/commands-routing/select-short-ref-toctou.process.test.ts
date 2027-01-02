// #3768: deterministic TOCTOU cache-publication race tests (AO_OFFLINE=0 and 1) and non-vacuity
// checks proving the W1-W15 write paths genuinely mutate state when given a valid full/unheld ref.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { parseYaml, type YamlMap } from "../core/yaml.ts";
import { buildDiscoveryCache } from "../host/discovery.ts";

const orch = join(import.meta.dirname, "../../../skills/agent-orchestration/scripts/orch.py");
const cli = join(import.meta.dirname, "../cli.ts");
const mainPath = join(import.meta.dirname, "../main.ts");
const wireNodePath = join(import.meta.dirname, "../slice-router/wire-node.ts");
const FULL = "github.com/acme/orchard#7";
const root = mkdtempSync(join(tmpdir(), "select-short-ref-toctou-"));
after(() => rmSync(root, { recursive: true, force: true }));

let made = 0;
const BASE_ASSETS =
  "version: 1\nproviders:\n  - id: claude\n    status: ok\n  - id: codex\n    status: ok\n";
const PICK = [
  "--implementer",
  "claude:claude-opus-5-5",
  "--complexity",
  "standard",
  "--risk",
  "low",
  "--available",
  "claude:claude-opus-5-5,codex:gpt-6-2-sol",
];
const REVIEW = ["select", "--role", "reviewer", ...PICK, "--run-id", "auto"];

function makeBox(assetsText = BASE_ASSETS) {
  const base = join(root, String(made++));
  const [home, work] = [join(base, "home"), join(base, "work")];
  mkdirSync(home, { recursive: true });
  mkdirSync(work);
  const assetsPath = join(home, "assets.yaml");
  writeFileSync(assetsPath, assetsText);
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: home,
    XDG_STATE_HOME: join(home, "state"),
    AGENT_ORCHESTRATION_ASSETS: assetsPath,
    LANG: "C.UTF-8",
    PYTHONDONTWRITEBYTECODE: "1",
    AO_HOST_ID: "h",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_DATE: "2027-01-01T00:00:00Z",
    GIT_COMMITTER_DATE: "2027-01-01T00:00:00Z",
    AO_OFFLINE: "1",
    AO_LEDGER_CACHE: "0",
    AO_NO_DAEMON: "1",
    AO_ENGINE: "hybrid",
  };
  const git = (...args: string[]) => {
    const done = spawnSync("git", args, { cwd: work, env, encoding: "utf8" });
    assert.equal(done.status, 0, done.stderr);
    return done.stdout.trim();
  };
  git("init", "-qb", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.invalid");
  git("remote", "add", "origin", "https://github.com/acme/orchard.git");
  const commit = (text: string) => {
    writeFileSync(join(work, "a.txt"), text);
    git("add", ".");
    git("commit", "-qm", text);
    return git("rev-parse", "HEAD");
  };
  const from = commit("base");
  const head = commit("feature");
  const ledger = join(home, "ledger.jsonl");
  const gates = ledger + ".gates.json";
  const lock = ledger + ".reviews.lock.sqlite";
  return { home, work, base: from, head, assetsPath, ledger, gates, lock, env };
}

void test("TOCTOU: concurrent cache publication between initial check and bridge still holds with 0 writes", () => {
  const driver = join(root, "race-driver.ts");
  writeFileSync(
    driver,
    `import { rmSync, writeFileSync } from "node:fs";
import process from "node:process";
import { main } from ${JSON.stringify(mainPath)};
import { runNodePorted } from ${JSON.stringify(wireNodePath)};

const cacheFile = process.env.RACE_CACHE_FILE ?? "";
const cacheJson = process.env.RACE_CACHE_JSON ?? "";
const dropOnRetry = process.env.RACE_DROP_ON_RETRY === "1";
const mutatedAssets = process.env.RACE_MUTATED_ASSETS ?? "";
let published = false;
const code = await main(async (argv, selectCapture) => {
  if (selectCapture?.bridged === true) {
    if (dropOnRetry) rmSync(cacheFile, { force: true });
    if (mutatedAssets !== "") writeFileSync(process.env.AGENT_ORCHESTRATION_ASSETS ?? "", mutatedAssets);
  }
  const res = await runNodePorted(argv, { selectCapture });
  if (res === undefined && !published) {
    published = true;
    writeFileSync(cacheFile, cacheJson);
  }
  return res;
}, false);
if (code !== undefined) process.exitCode = code;
`,
  );

  const cases: readonly {
    name: string;
    offline: string;
    prefix: readonly string[];
    dropOnRetry?: true;
    mutatedAssets?: string;
    assetsOptIn?: true;
  }[] = [
    { name: "AO_OFFLINE=1 + --harness codex", offline: "1", prefix: ["--harness", "codex"] },
    { name: "AO_OFFLINE=0 + --harness=", offline: "0", prefix: ["--harness="] },
    {
      name: "AO_OFFLINE=0 + --ha=codex --harness=",
      offline: "0",
      prefix: ["--ha=codex", "--harness="],
    },
    {
      name: "AO_OFFLINE=1 + --harness codex + cache deleted before bridged hold",
      offline: "1",
      prefix: ["--harness", "codex"],
      dropOnRetry: true,
    },
    {
      name: "F1: slice_overrides.select mutated to invalid before bridged hold",
      offline: "1",
      prefix: ["--harness", "codex"],
      assetsOptIn: true,
      mutatedAssets: `${BASE_ASSETS}preferences:\n  runtime:\n    engine: hybrid\n    slice_overrides:\n      select: invalid\n`,
    },
    {
      name: "F1: runtime.engine mutated to python before bridged hold",
      offline: "1",
      prefix: ["--harness", "codex"],
      assetsOptIn: true,
      mutatedAssets: `${BASE_ASSETS}preferences:\n  runtime:\n    engine: python\n`,
    },
  ];

  for (const c of cases) {
    const assetsText =
      c.assetsOptIn === true
        ? `${BASE_ASSETS}preferences:\n  runtime:\n    engine: hybrid\n`
        : BASE_ASSETS;
    const box = makeBox(assetsText);
    const assets = parseYaml(readFileSync(box.assetsPath, "utf8")) as YamlMap;
    const cachePath = join(box.home, "discovery.json");
    const cachePayload = JSON.stringify(
      buildDiscoveryCache({
        harness: "codex",
        source: "cli",
        assets,
        now: new Date(),
        providers: [{ id: "codex", can_run_child: true, models: ["gpt-6-2-sol"] }],
      }),
    );
    const argv = [
      ...c.prefix,
      "select",
      "--role",
      "reviewer",
      ...PICK.slice(0, -2),
      "--run-id",
      "auto",
      "--ref",
      "#7",
    ];
    const env: NodeJS.ProcessEnv = {
      ...box.env,
      AO_OFFLINE: c.offline,
      AO_DISCOVERY_FILE: cachePath,
      RACE_CACHE_FILE: cachePath,
      RACE_CACHE_JSON: cachePayload,
      RACE_DROP_ON_RETRY: c.dropOnRetry === true ? "1" : "0",
      RACE_MUTATED_ASSETS: c.mutatedAssets ?? "",
    };
    if (c.assetsOptIn === true) delete env.AO_ENGINE;
    const done = spawnSync(process.execPath, [driver, ...argv], {
      cwd: box.work,
      env,
      encoding: "utf8",
    });
    assert.equal(done.status, 3, `${c.name}: ${done.stdout}${done.stderr}`);
    assert.ok(done.stdout.includes("action: hold selection; "), `${c.name}: ${done.stdout}`);
    assert.ok(done.stdout.includes(FULL), `${c.name}: ${done.stdout}`);
    assert.equal(existsSync(box.ledger), false, `${c.name}: ledger must not be created`);
    assert.equal(existsSync(box.gates), false, `${c.name}: gates must not be created`);
    assert.equal(existsSync(box.lock), false, `${c.name}: lock must not be created`);
  }
});

void test("non-vacuity: W3, W7, W8, W10, W11, W15 fixtures genuinely write when not held by #3391", () => {
  // W3: --final-review with unclaimed review-cap slot writes select-receipt on FULL.
  const b3 = makeBox();
  writeFileSync(
    b3.ledger,
    JSON.stringify({
      event: "review-cap",
      ts: new Date().toISOString(),
      repo: "orchard",
      ref: FULL,
      ref_identity: { kind: "pr", repository: "github.com/acme/orchard", item: "7" },
      decision: "final-review",
    }) + "\n",
  );
  const r3 = spawnSync(
    process.execPath,
    [cli, ...REVIEW, "--ref", FULL, "--final-review", "--base", b3.base, "--head", b3.head],
    { cwd: b3.work, env: b3.env, encoding: "utf8" },
  );
  assert.equal(r3.status, 0, r3.stdout + r3.stderr);
  assert.ok(readFileSync(b3.ledger, "utf8").includes('"select-receipt"'));

  // W7: --plan with short-ref item ID PR-7 writes select-receipt on Python without the #3391 hold.
  const b7 = makeBox();
  const plan = join(b7.home, "plan.md");
  writeFileSync(
    plan,
    "# Open plan\n\n## Current state\n\n### Items\n\n" +
      "| ID | Item | State | PR / issue | Needs owner |\n| --- | --- | --- | --- | --- |\n" +
      "| PR-7 | Review item | pending | #7 | no |\n",
  );
  const r7 = spawnSync("python3", [orch, ...REVIEW, "--plan", plan, "--ref", "PR-7"], {
    cwd: b7.work,
    env: { ...b7.env, AO_ENGINE: "python", AO_NATIVE: "0", _AO_HANDED_OFF: "1" },
    encoding: "utf8",
  });
  assert.equal(r7.status, 0, r7.stdout + r7.stderr);
  assert.ok(readFileSync(b7.ledger, "utf8").includes('"select-receipt"'));

  // W8: both providers exhausted writes resume follow-up in assets.yaml + gate hold in ledger/.gates.json.
  const b8 = makeBox(
    "version: 1\nproviders:\n" +
      "  - id: claude\n    status: exhausted\n    exhausted_until: 2099-01-01T00:00:00Z\n" +
      "  - id: codex\n    status: exhausted\n    exhausted_until: 2099-01-01T00:00:00Z\n",
  );
  const r8 = spawnSync(process.execPath, [cli, ...REVIEW, "--ref", FULL], {
    cwd: b8.work,
    env: b8.env,
    encoding: "utf8",
  });
  assert.equal(r8.status, 4, r8.stdout + r8.stderr);
  assert.ok(readFileSync(b8.assetsPath, "utf8").includes("followups:"));
  assert.ok(readFileSync(b8.ledger, "utf8").includes('"gate"'));
  assert.equal(existsSync(b8.gates), true);

  // W10: high-risk degraded fallback writes preferred-review follow-up in assets.yaml + select-receipt.
  const b10 = makeBox(
    "version: 1\nproviders:\n  - id: claude\n    status: ok\n" +
      "  - id: codex\n    status: exhausted\n    exhausted_until: 2099-01-01T00:00:00Z\n",
  );
  const r10 = spawnSync(
    process.execPath,
    [
      cli,
      "select",
      "--role",
      "reviewer",
      "--implementer",
      "claude:claude-opus-5-5",
      "--complexity",
      "frontier",
      "--risk",
      "high",
      "--below-tier",
      "proceed",
      "--available",
      "claude:claude-haiku-5-5,codex:gpt-6-2-sol",
      "--run-id",
      "auto",
      "--ref",
      FULL,
    ],
    { cwd: b10.work, env: b10.env, encoding: "utf8" },
  );
  assert.equal(r10.status, 0, r10.stdout + r10.stderr);
  assert.ok(readFileSync(b10.assetsPath, "utf8").includes("preferred-review"));
  assert.ok(readFileSync(b10.ledger, "utf8").includes('"select-receipt"'));

  // W11: pending gate in .gates.json is resolved and cleared on FULL.
  const b11 = makeBox();
  writeFileSync(
    b11.gates,
    JSON.stringify({
      [`select:orchard/${FULL}`]: {
        gate: "select",
        ref: `orchard/${FULL}`,
        reason: "hold",
        inputs: null,
        grants: {},
        followups: [],
      },
    }) + "\n",
  );
  const r11 = spawnSync(process.execPath, [cli, ...REVIEW, "--ref", FULL], {
    cwd: b11.work,
    env: b11.env,
    encoding: "utf8",
  });
  assert.equal(r11.status, 0, r11.stdout + r11.stderr);
  const rows11 = readFileSync(b11.ledger, "utf8");
  assert.ok(rows11.includes('"select-receipt"') && rows11.includes('"gate"'), rows11);
  assert.equal(existsSync(b11.gates), false, "resolved gate index should be removed");

  // W15: 3 verified review-round rows on FULL hit cap hold (exit 3) and create .reviews.lock.sqlite.
  const b15 = makeBox();
  const roundRow = (n: number) =>
    JSON.stringify({
      event: "review-round",
      ts: new Date().toISOString(),
      repo: "orchard",
      ref: FULL,
      ref_identity: { kind: "pr", repository: "github.com/acme/orchard", item: "7" },
      run_id: `r${n}`,
      result: "findings",
    });
  writeFileSync(b15.ledger, [1, 2, 3].map(roundRow).join("\n") + "\n");
  const r15 = spawnSync(process.execPath, [cli, ...REVIEW, "--ref", FULL], {
    cwd: b15.work,
    env: b15.env,
    encoding: "utf8",
  });
  assert.equal(r15.status, 3, r15.stdout + r15.stderr);
  assert.ok(r15.stdout.includes("review-round --cap"), r15.stdout);
  assert.equal(existsSync(b15.lock), true, "cap hold with --run-id auto must acquire reviews lock");
});
