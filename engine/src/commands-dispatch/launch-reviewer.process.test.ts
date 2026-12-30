// Compiled reviewer launches (LN-5c, #618): native output, payload and ledger against `orch.py`.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { pythonRegex } from "../parity/regex.ts";
import { skillFile } from "../skill-dir.ts";
import { runLaunch } from "./launch.ts";

const group = (models: string) =>
  `groups: [{ name: g, models: [${models}], status: ok, used_percent: 10, resets_at: 2030-01-02T00:00:00+00:00 }]`;
const CODEX = `version: 1\nproviders:\n  - id: codex\n    status: ok\n    ${group("gpt-6-2-sol, gpt-6-1-terra, gpt-6-luna")}\n`;
const BOTH = `${CODEX}  - id: claudeAgent\n    status: ok\n    ${group("claude-opus-5-5, claude-sonnet-5-5")}\n`;
const STALE = '{"modelSelection": {}, "clientRequestId": "old"}\n';
const RUBRIC = {
  low: "{ size: 1, uncertainty: 1, deps: 0, consequences: 0, verification: 1, coordination: 0 }",
  high: "{ size: 0, uncertainty: 0, deps: 0, consequences: 2, verification: 0, coordination: 0 }",
};
const SKIP = "- Review-skip: claudeAgent -> infra/**; codex -> ./docs/*.md\n";

type Setup = {
  assets?: string;
  policy?: string;
  offers?: string;
  implementer?: string;
  risk?: "low" | "high";
  brief?: string;
  git?: boolean;
  /** Ledger rows; `HEAD` stands for the checkout's commit. */
  ledger?: string;
  stale?: boolean;
};

function box(t: test.TestContext, setup: Setup = {}) {
  const cwd = mkdtempSync(join(tmpdir(), "ln5c-launch-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const state = join(cwd, ".config/agent-orchestration");
  mkdirSync(join(state, "plans"), { recursive: true });
  mkdirSync(join(cwd, ".agents"));
  writeFileSync(
    join(cwd, ".agents/orchestration.md"),
    `- Repo-name: orchard\n${setup.policy ?? ""}`,
  );
  writeFileSync(join(state, "assets.yaml"), setup.assets ?? BOTH);
  writeFileSync(
    join(cwd, "brief.txt"),
    setup.brief ??
      "GOAL: Review the patch.\nCONTEXT / KNOWN FACTS: Two files.\nVERIFICATION: Run checks.\n",
  );
  writeFileSync(
    join(cwd, "task.launch.yaml"),
    `role: reviewer
title: "review patch"
repo: .
brief_inputs: brief.txt
implementer: ${setup.implementer ?? "gpt-6-2-sol"}
available: [${setup.offers ?? "codex:gpt-6-2-sol, claudeAgent:claude-opus-5-5"}]
rubric: ${RUBRIC[setup.risk ?? "low"]}
`,
  );
  const env = {
    HOME: cwd,
    PATH: process.env.PATH,
    _AO_HANDED_OFF: "1",
    LANG: "C.UTF-8",
    TZ: "UTC",
    GIT_CONFIG_NOSYSTEM: "1",
  };
  let head = "";
  if (setup.git !== false) {
    const git = (...args: string[]) => {
      const done = spawnSync("git", args, { cwd, env, encoding: "utf8" });
      assert.equal(done.status, 0, done.stderr);
      return done.stdout.trim();
    };
    git("init", "-q");
    git("add", ".agents");
    git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "base");
    head = git("rev-parse", "HEAD");
  }
  const file = join(state, "ledger.jsonl");
  const payload = join(cwd, "task.payload.json");
  const reset = () => {
    for (const name of readdirSync(state))
      if (name.startsWith("ledger.jsonl")) rmSync(join(state, name), { force: true });
    if (setup.ledger !== undefined) writeFileSync(file, setup.ledger.replaceAll("HEAD", head));
    rmSync(payload, { force: true });
    if (setup.stale === true) writeFileSync(payload, STALE);
  };
  reset();
  return {
    cwd,
    env,
    assetsPath: join(state, "assets.yaml"),
    repoRoot: cwd,
    file,
    payload,
    head,
    reset,
  };
}
type Box = ReturnType<typeof box>;

const read = (path: string) => (existsSync(path) ? readFileSync(path, "utf8") : undefined);
const python = (ctx: Box, args: string[]) =>
  spawnSync("python3", [skillFile("scripts/orch.py"), "launch", "task.launch.yaml", ...args], {
    cwd: ctx.cwd,
    env: ctx.env,
    encoding: "utf8",
  });
const lastRow = (file: string) =>
  JSON.parse(read(file)?.trim().split("\n").at(-1) ?? "{}") as Record<string, unknown>;

function parity(t: test.TestContext, ctx: Box, args: string[], status: number): string {
  const py = python(ctx, args);
  assert.equal(py.status, status, py.stdout + py.stderr);
  const expected = { payload: read(ctx.payload), ledger: read(ctx.file) };
  const selected = status === 0 ? lastRow(ctx.file) : undefined;
  if (selected) t.mock.timers.enable({ apis: ["Date"], now: Date.parse(String(selected.ts)) });
  ctx.reset();
  const seeded = read(ctx.file) ?? "";
  const ts = runLaunch(["task.launch.yaml", ...args], ctx);
  assert.equal(ts.status, "handled", JSON.stringify(ts));
  assert.equal(ts.exitCode, py.status);
  assert.equal(ts.stderr, py.stderr);
  assert.equal(read(ctx.payload), expected.payload);
  if (selected === undefined) {
    assert.equal(ts.stdout, py.stdout);
    assert.equal(read(ctx.file), expected.ledger);
    return expected.payload ?? "";
  }
  const actual = lastRow(ctx.file);
  assert.equal(ts.stdout, py.stdout.replaceAll(String(selected.run_id), String(actual.run_id)));
  for (const row of [selected, actual])
    for (const key of ["run_id", "ts", "idempotency_key"]) delete row[key];
  assert.equal(JSON.stringify(actual), JSON.stringify(selected));
  // One appended row each, over the same prior ledger.
  for (const text of [read(ctx.file) ?? "", expected.ledger ?? ""]) {
    assert.ok(text.startsWith(seeded));
    assert.equal(text.slice(seeded.length).split("\n").length, 2);
  }
  return expected.payload ?? "";
}

function defers(ctx: Box, args: string[], reason: string): void {
  const before = [read(ctx.payload), read(ctx.file)];
  assert.deepEqual(runLaunch(["task.launch.yaml", ...args], ctx), { status: "defer", reason });
  assert.deepEqual([read(ctx.payload), read(ctx.file)], before);
}

const sha = (digit: string) => digit.repeat(40);
const round = (fields: Record<string, unknown>) =>
  JSON.stringify({
    event: "review-round",
    ts: "2026-12-01T10:00:00+00:00",
    repo: "orchard",
    ref: "task-a",
    base: sha("a"),
    head: "HEAD",
    dirty: false,
    ...fields,
  }) + "\n";
const ROUNDS =
  round({ run_id: "r1", head: sha("b"), result: "findings", finding_classes: { security: 2 } }) +
  round({ run_id: "r2", result: "clean" }) +
  round({ run_id: "r3", result: "odd", finding_classes: { unknown: 1 } }) +
  round({ run_id: "r4", ref: "task-b", result: "regression" });

for (const [name, paths, selection] of [
  ["a matching glob drops its provider", ["infra/ci/run.sh"], "codex:"],
  ["a `./` rule and a `./` path both normalize", ["./docs/guide.md"], "claudeAgent:"],
  ["a doubled `./` is stripped twice", ["././infra/x"], "codex:"],
  ["a doubled backslash prefix is stripped twice", [String.raw`.\.\infra\x`], "codex:"],
  ["one matching path among several is enough", ["src/a.ts", "infra/x"], "codex:"],
  ["an unmatched path keeps every offer", ["docs/deep/guide.md", "src/a.ts"], "claudeAgent:"],
  ["a glob path never matches a rule", ["infra/**", "infra/[ab].tf", "infra/?"], "claudeAgent:"],
  ["no paths keep every offer", [], "claudeAgent:"],
] as const) {
  await test(`Review-skip on a compiled reviewer: ${name}`, (t) => {
    const ctx = box(t, { policy: SKIP });
    const args = paths.length > 0 ? ["--paths", ...paths] : [];
    assert.ok(parity(t, ctx, args, 0).includes(`SELECTION: ${selection}`));
  });
}

for (const [name, setup, args, shown] of [
  ["stage 1, different family", {}, [], "SELECTION: claudeAgent:"],
  [
    "stage 2, same family and different model",
    { assets: CODEX, offers: "codex:gpt-6-2-sol, codex:gpt-6-1-terra" },
    [],
    "reviewer: same-family (different model, fresh context)",
  ],
  [
    "stage 3, same model",
    { assets: CODEX, offers: "codex:gpt-6-2-sol" },
    [],
    "reviewer: same-family (same-model, fresh context)",
  ],
  [
    "stage 3 after Review-skip removes the other family",
    { policy: SKIP },
    ["--paths", "infra/main.tf"],
    "reviewer: same-family (same-model, fresh context)",
  ],
  [
    "native same-family review from --available",
    { assets: CODEX },
    ["--available", "codex:gpt-6-2-sol,codex:gpt-6-1-terra"],
    "reviewer: same-family (different model, fresh context)",
  ],
  [
    "a Claude author gets a Codex reviewer",
    { implementer: "claude-opus-5-5" },
    [],
    "SELECTION: codex:",
  ],
  ["high risk", { risk: "high" }, ["--paths", "src/a.ts"], "/high"],
  [
    "the codex harness",
    { assets: CODEX, offers: "codex:gpt-6-2-sol" },
    ["--harness", "codex"],
    '"harness": "codex"',
  ],
] as const) {
  await test(`compiled reviewer independence: ${name}`, (t) => {
    assert.ok(parity(t, box(t, setup), [...args], 0).includes(shown));
  });
}

await test("prior rounds, policy options and the reviewed head reach the brief", (t) => {
  const ctx = box(t, {
    ledger: ROUNDS,
    policy:
      '- Review-options: {"reviewer_runs_ci_suites": true, "after_cap_blocking": ["security"]}\n' +
      "- Review: Read the guide.\n",
  });
  const payload = parity(t, ctx, ["--ref", "task-a", "--paths", "src/a.ts"], 0);
  for (const text of [
    `REVIEWED HEAD: ${ctx.head}`,
    `PRIOR FINDINGS: ${sha("b")}: security=2`,
    `REVIEWED RANGES: ${sha("a")}..${sha("b")}, ${sha("a")}..${ctx.head}`,
    "Rerun CI suites: true",
    "DELTA BLOCKING CLASSES: security.",
    "REPOSITORY GUIDE: Read the guide.",
  ])
    assert.ok(payload.includes(text), text);
});

await test("a review preference in assets reaches the brief", (t) => {
  const assets = `${BOTH}preferences:\n  review:\n    reviewer_runs_ci_suites: true\n`;
  assert.ok(parity(t, box(t, { assets }), [], 0).includes("Rerun CI suites: true"));
});

for (const [name, setup, action] of [
  ["a checkout without a commit", { git: false }, "pass --head with a full review commit SHA"],
  [
    "a malformed review round",
    { ledger: round({ run_id: "r1", ref: "review-patch", head: "short" }) },
    "repair the malformed review round in the review ledger",
  ],
  ["incomplete brief inputs", { brief: "GOAL: only\n" }, "add a non-empty"],
] as const) {
  await test(`a compiled reviewer refusal removes the stale payload: ${name}`, (t) => {
    const ctx = box(t, { ...setup, stale: true });
    const py = python(ctx, []);
    assert.ok(py.stdout.includes(`action: ${action}`), py.stdout);
    ctx.reset();
    parity(t, ctx, [], 1);
    assert.equal(existsSync(ctx.payload), false);
  });
}

await test("a tripled `./` is refused by Python and defers", (t) => {
  const ctx = box(t, { policy: SKIP, stale: true });
  const py = python(ctx, ["--paths", "./././infra/x"]);
  assert.equal(py.status, 1, py.stdout + py.stderr);
  assert.ok(py.stdout.includes("replace the --paths entry"), py.stdout);
  ctx.reset();
  defers(ctx, ["--paths", "./././infra/x"], "compiled launch needs Python path diagnostics");
});

await test("invalid --paths are refused before the pause and the Review-skip rules", (t) => {
  const ctx = box(t, { policy: SKIP, stale: true });
  writeFileSync(
    join(ctx.cwd, ".config/agent-orchestration/plans/held.md"),
    "<!-- orch:paused all -->\n",
  );
  const py = python(ctx, ["--paths", "../infra/x"]);
  assert.equal(py.status, 1, py.stdout + py.stderr);
  assert.ok(py.stdout.includes("replace the --paths entry"), py.stdout);
  ctx.reset();
  defers(ctx, ["--paths", "../infra/x"], "compiled launch needs Python path diagnostics");
});

for (const [name, setup, args, reason] of [
  [
    "a Review-skip rule Python drops",
    { policy: "- Review-skip: claudeAgent infra/**\n" },
    ["--paths", "infra/x"],
    "Review-skip rule needs Python",
  ],
  [
    "a Review-skip glob with braces",
    { policy: "- Review-skip: claudeAgent -> {infra,ops}/**\n" },
    ["--paths", "infra/x"],
    "Review-skip rule needs Python",
  ],
  [
    "an unknown review option",
    { policy: '- Review-options: {"future": 1}\n' },
    [],
    "compiled launch needs policy validation",
  ],
  [
    "an explicit ref whose recorded identity names another item",
    {
      ledger: round({
        run_id: "r1",
        ref_identity: { version: 1, kind: "local", namespace: "orchard", local_id: "task-b" },
      }),
    },
    ["--ref", "task-a"],
    "local ref collision",
  ],
  [
    "an unreadable ledger row",
    { ledger: `${round({ run_id: "r1" })}broken\n` },
    [],
    "ledger row needs Python",
  ],
  [
    "Review-skip removes every offer",
    { policy: SKIP, offers: "claudeAgent:claude-opus-5-5" },
    ["--paths", "infra/x"],
    "Review-skip removed every offer",
  ],
  [
    "an offer with a skip note",
    { offers: "codex:gpt-6-2-sol, codex:gpt-6-1-sol" },
    [],
    "reviewer skip notes need Python",
  ],
] as const) {
  await test(`a compiled reviewer defers without writing: ${name}`, (t) => {
    defers(box(t, setup), [...args], reason);
  });
}

/** Rotates `rows` out of the ledger and launches natively with a private, empty cache folder. */
function launchRotated(t: test.TestContext, ctx: Box, rows: string) {
  const cache = join(ctx.cwd, "private-cache");
  mkdirSync(cache);
  writeFileSync(`${ctx.file}.archive-0000000000000001`, rows);
  // Summaries of an archive younger than two seconds are never cached.
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 60_000 });
  const at = { ...ctx, env: { ...ctx.env, XDG_CACHE_HOME: cache } };
  const result = runLaunch(["task.launch.yaml", "--ref", "task-a"], at);
  return { result, cached: readdirSync(cache, { recursive: true }) };
}

await test("a launch that defers in admission caches no archive summary", (t) => {
  const ref_identity = { version: 1, kind: "local", namespace: "orchard", local_id: "task-b" };
  const { result, cached } = launchRotated(t, box(t), round({ run_id: "r1", ref_identity }));
  assert.deepEqual(result, { status: "defer", reason: "local ref collision" });
  assert.deepEqual(cached, []);
});

await test("a handled launch reads archived rounds as Python does and caches no summary", (t) => {
  const ctx = box(t);
  const rows = ROUNDS.replaceAll("HEAD", ctx.head);
  writeFileSync(`${ctx.file}.archive-0000000000000001`, rows);
  const py = python(ctx, ["--ref", "task-a"]);
  assert.equal(py.status, 0, py.stdout + py.stderr);
  // The request ID ends in the minute, and the native clock runs ahead.
  const minute = pythonRegex('-[0-9]{12}"');
  const payload = () => (read(ctx.payload) ?? "").replace(minute, "");
  const expected = payload();
  assert.ok(expected.includes(`PRIOR FINDINGS: ${sha("b")}: security=2`), expected);
  ctx.reset();
  const { result, cached } = launchRotated(t, ctx, rows);
  assert.equal(result.status, "handled", JSON.stringify(result));
  assert.equal(payload(), expected);
  assert.deepEqual(cached, []);
});
