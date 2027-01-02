// `--available @file` of `review-round` and `land-check`, and `--from-report` with and without a
// `swarmready` on PATH, through the CLI with Python disabled, against the Python oracle.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { test } from "node:test";

import { makeRepoFixture } from "../landing/node-compositor-fixture.test.ts";
import { expandAvailable, harnessView } from "./caller-view.ts";
import { runReviewRoundCommand } from "./review-round-cli.ts";
import { parseAssets } from "./round-adapters.ts";

const ROOT = resolve(import.meta.dirname, "../../../..");
const ORCH = join(ROOT, "skills/agent-orchestration/scripts/orch.py");
const CLI = join(ROOT, "engine/src/cli.ts");
const PYTHON = { AO_ENGINE: "python", AO_NATIVE: "0", AO_OFFLINE: "1", AO_LEDGER_CACHE: "0" };

const FILES: Readonly<Record<string, string | Buffer>> = {
  "pairs.txt": "codex:gpt-6-3-astra\n# note\n\n claude:claude-opus-5-5 , codex:x # tail\n",
  "empty.txt": "",
  "comments.txt": "# only\n  # comments\n",
  "latin.txt": Buffer.from([0x63, 0xff]),
  "broken.json": "{x",
  "none.json": '{"providers": []}',
  "offers.json":
    '{"providers": [{"id": "codex", "canRunChildTask": true, "models": [{"id": "m"}]}]}',
};

const fx = makeRepoFixture("## Orchestration\n- Repo-name: demo\n");
test.after(() => rmSync(fx.dir, { recursive: true, force: true }));
for (const [name, text] of Object.entries(FILES)) writeFileSync(join(fx.dir, name), text);
mkdirSync(join(fx.dir, "folder"));
const bin = join(fx.dir, "bin");
mkdirSync(bin);
writeFileSync(join(bin, "swarmready"), "#!/bin/sh\nexit 0\n");
chmodSync(join(bin, "swarmready"), 0o755);
writeFileSync(
  join(fx.dir, "report.md"),
  "VERDICT: clean\nFINDINGS: none\nVERIFICATION: ran tests\n",
);

/** The host's PATH without `swarmready`: a directory that has one is replaced by links to the rest. */
const PATH = (fx.env.PATH ?? process.env.PATH ?? "")
  .split(delimiter)
  .map((dir, index) => {
    if (!existsSync(join(dir, "swarmready"))) return dir;
    const links = join(fx.dir, `path-${index}`);
    mkdirSync(links);
    for (const name of readdirSync(dir))
      if (name !== "swarmready") symlinkSync(resolve(dir, name), join(links, name));
    return links;
  })
  .join(delimiter);

/** Each side's answer over its own copy of the state directory. */
function both(argv: readonly string[]) {
  const answers = [
    ["python3", ORCH, PYTHON],
    [process.execPath, CLI, { AO_ENGINE: "ts", AO_ALLOW_PYTHON: "0" }],
  ] as const;
  const [python, engine] = answers.map(([program, script, pins]) => {
    const state = join(fx.dir, "run");
    rmSync(state, { recursive: true, force: true });
    cpSync(join(fx.dir, "state"), state, { recursive: true });
    const run = spawnSync(program, [script, ...argv, "--assets", join(state, "assets.yaml")], {
      cwd: fx.dir,
      env: { ...fx.env, PATH, AO_NO_DAEMON: "1", ...pins },
      encoding: "utf8",
    });
    const stderr = run.stderr
      .split("\n")
      .filter((line) => !line.startsWith("lineage: "))
      .join("\n");
    return { status: run.status, stdout: run.stdout, stderr };
  });
  assert.ok(python !== undefined && engine !== undefined);
  return { python, engine };
}

const range = ["--base", fx.base, "--head", fx.head, "--now", "2026-12-30T10:00:00Z"];
const round = [
  "review-round",
  "--ref",
  "github.com/org/demo#1",
  "--run-id",
  "r1",
  "--repo-dir",
  fx.repo,
  ...range,
];
const setting = ["--reviewer", "claude:claude-opus-5-5@high"];
setting.push("--implementer", "codex:gpt-6-3-astra@high", "--evidence", "diff-ok");
const land = ["land-check", "--ref", "PR-1", "--risk", "low", "--repo", fx.repo, ...range];

void test("--available @file reads or refuses each file as Python does", () => {
  const recorded = new Set(["pairs.txt", " pairs.txt", "empty.txt", "comments.txt", "offers.json"]);
  for (const name of [...Object.keys(FILES), " pairs.txt", "missing.txt", "folder", ""]) {
    const available = ["--available", "@" + name];
    const { python, engine } = both([...round, ...setting, "--result", "clean", ...available]);
    assert.deepEqual(engine, python, name);
    assert.equal(python.status, recorded.has(name) ? 0 : 1, name);
  }
  for (const name of ["pairs.txt", "latin.txt", "offers.json"]) {
    const { python, engine } = both([...land, "--available", "@" + name]);
    assert.deepEqual(engine, python, name);
  }
});

void test("--from-report defers unrecorded where the evidence store can act, and runs elsewhere", () => {
  const argv = [...round, ...setting, "--from-report", join(fx.dir, "report.md")];
  const { python, engine } = both(argv);
  assert.deepEqual(engine, python);
  assert.equal(engine.status, 0);
  const state = join(fx.dir, "deferred");
  cpSync(join(fx.dir, "state"), state, { recursive: true });
  const before = readdirSync(state);
  const env = { ...fx.env, PATH: `${bin}${delimiter}${PATH}`, AO_NO_DAEMON: "1" };
  const args = [...argv.slice(1), "--assets", join(state, "assets.yaml")];
  assert.deepEqual(runReviewRoundCommand(args, { cwd: fx.dir, env, home: fx.env.HOME }), {
    status: "defer",
    reason: "the imported report store runs after the write",
  });
  assert.deepEqual(readdirSync(state), before);
});

void test("a file the shared reader refuses in its own words defers to Python", () => {
  writeFileSync(join(fx.dir, "large.txt"), "codex:m\n" + "#".repeat(1024 * 1024));
  symlinkSync("loop.txt", join(fx.dir, "loop.txt"));
  for (const available of ["@ large.txt", "@/dev/null", "@loop.txt"]) {
    const a = { available };
    const read = () => expandAvailable(a, "review-round", { cwd: fx.dir, env: {} });
    assert.throws(read, { message: "--available file needs Python" }, available);
    assert.equal(a.available, available);
  }
});

void test("a capabilities file implies t3, and the overlay's pools filter the offers", () => {
  const a: Record<string, unknown> = { available: "@offers.json" };
  const offered = expandAvailable(a, "review-round", { cwd: fx.dir, env: {} });
  assert.deepEqual(offered, { env: { AGENT_ORCHESTRATION_HARNESS: "t3" } });
  assert.equal(a.available, "codex:m");
  for (const [env, named, harness] of [
    [{ CODEX_THREAD_ID: "c" }, undefined, "t3"],
    [{ CODEX_THREAD_ID: "c" }, "codex", undefined],
    [{ AGENT_ORCHESTRATION_HARNESS: "codex" }, undefined, "codex"],
  ] as const) {
    const args = { available: "@offers.json", current_harness: named };
    const seen = expandAvailable(args, "review-round", { cwd: fx.dir, env });
    assert.ok("env" in seen);
    assert.equal(seen.env.AGENT_ORCHESTRATION_HARNESS, harness);
  }
  const text =
    "providers: [{id: codex}, {id: claude}]\nharnesses: {t3: {providers: {claude: {}}}}\n";
  const loaded = parseAssets(text, "assets.yaml");
  assert.ok(loaded.ok);
  const offers = { available: "codex:m, claude:n" };
  const view = harnessView({ map: loaded.assets, text }, { T3CODE_THREAD_ID: "x" }, offers);
  assert.equal(offers.available, "claude:n");
  assert.deepEqual([view.harness, view.map.has("harnesses")], ["t3", false]);
});
