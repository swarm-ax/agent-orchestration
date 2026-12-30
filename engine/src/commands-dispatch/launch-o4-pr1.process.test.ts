import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { skillFile } from "../skill-dir.ts";
import { runLaunch } from "./launch.ts";

const SPEC = `role: implementer
title: prune cherry
repo: .
brief: brief.txt
rubric: { size: 1, uncertainty: 1, deps: 0, consequences: 0, verification: 1, coordination: 0 }
available: [codex:gpt-6-2-sol]
`;
const ASSETS = `version: 1
providers:
  - id: codex
    status: ok
    groups:
      - name: g
        models: [gpt-6-2-sol]
        status: ok
        used_percent: 10
        resets_at: 2030-01-02T00:00:00+00:00
`;
const STALE = '{"modelSelection":{},"clientRequestId":"old"}\n';
const NOW = ["--now", "2026-11-26T12:34:56Z"];

function box(t: test.TestContext, spec: string, assets = ASSETS) {
  const cwd = mkdtempSync(join(tmpdir(), "launch-o4-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const state = join(cwd, ".config/agent-orchestration");
  mkdirSync(state, { recursive: true });
  const assetsPath = join(state, "assets.yaml");
  writeFileSync(assetsPath, assets);
  writeFileSync(join(cwd, "task.launch.yaml"), spec);
  writeFileSync(join(cwd, "brief.txt"), "GOAL: Fix parser.\n");
  return {
    cwd,
    assetsPath,
    repoRoot: cwd,
    env: {
      HOME: cwd,
      PATH: process.env.PATH,
      LANG: "C.UTF-8",
      AO_ENGINE: "python",
      _AO_HANDED_OFF: "1",
    } satisfies NodeJS.ProcessEnv as NodeJS.ProcessEnv,
  };
}

function tree(cwd: string, exact = false) {
  return readdirSync(cwd, { recursive: true, encoding: "utf8" })
    .sort()
    .map((name) => {
      const path = join(cwd, name);
      const st = statSync(path);
      // SQLite lock containers have runtime-specific bytes. Check their presence and mode.
      return [
        name,
        st.mode,
        st.isDirectory() || (!exact && name.endsWith(".lock.sqlite"))
          ? null
          : readFileSync(path).toString("hex"),
      ];
    });
}

function compare(
  ctx: ReturnType<typeof box>,
  extra: readonly string[],
  exit: number,
  reset: () => void,
) {
  const args = ["task.launch.yaml", ...NOW, ...extra];
  const py = spawnSync("python3", [skillFile("scripts/orch.py"), "launch", ...args], {
    cwd: ctx.cwd,
    env: ctx.env,
    encoding: "utf8",
  });
  assert.equal(py.status, exit, py.stdout + py.stderr);
  const expected = tree(ctx.cwd);
  reset();
  rmSync(ctx.assetsPath + ".lock.sqlite", { force: true });
  const ts = runLaunch(args, ctx);
  assert.deepEqual(ts, { status: "handled", exitCode: exit, stdout: py.stdout, stderr: py.stderr });
  assert.deepEqual(tree(ctx.cwd), expected);
}

for (const [name, spec, args, expected, custom] of [
  ["relative output in a new directory", SPEC, ["--out", "nested/a b.json"], 0, "nested/a b.json"],
  [
    "custom output and conversation language",
    SPEC,
    ["--out", "nested/a b.json", "--conversation-language", "fil-Latn"],
    0,
    "nested/a b.json",
  ],
  [
    "invalid spec cleans only explicit output",
    SPEC.replace("brief.txt", "missing.txt"),
    ["--out", "custom.json"],
    1,
    "custom.json",
  ],
  ["non-Codex profile", SPEC, ["--codex-profile", "local"], 1, "task.payload.json"],
  ["invalid language", SPEC, ["--conversation-language", "en_US"], 1, "task.payload.json"],
  [
    "Codex worktree refusal",
    SPEC + "workspace: { strategy: worktree, base: main }\n",
    ["--harness", "codex"],
    1,
    "task.payload.json",
  ],
  [
    "Codex missing workdir",
    SPEC + "workspace: { strategy: existing_worktree, worktree_path: missing }\n",
    ["--harness", "codex"],
    1,
    "task.payload.json",
  ],
] as const) {
  await test(name, (t) => {
    const ctx = box(t, spec);
    const payload = join(ctx.cwd, custom);
    if (expected === 1) writeFileSync(payload, STALE);
    compare(ctx, args, expected, () => {
      rmSync(join(ctx.cwd, "nested"), { recursive: true, force: true });
      if (expected === 1) writeFileSync(payload, STALE);
    });
  });
}

await test("standalone CLI resolves a secondary Codex profile without Python", (t) => {
  const ctx = box(
    t,
    SPEC.replace("codex:gpt-", "codex-alt:gpt-"),
    ASSETS.replace("id: codex", "id: codex-alt"),
  );
  const args = [
    "task.launch.yaml",
    ...NOW,
    "--harness",
    "codex",
    "--codex-profile",
    "second account",
  ];
  const py = spawnSync("python3", [skillFile("scripts/orch.py"), "launch", ...args], {
    cwd: ctx.cwd,
    env: ctx.env,
    encoding: "utf8",
  });
  assert.equal(py.status, 0, py.stdout + py.stderr);
  const expected = tree(ctx.cwd);
  rmSync(join(ctx.cwd, "task.payload.json"));
  rmSync(ctx.assetsPath + ".lock.sqlite", { force: true });
  const bin = join(ctx.cwd, "stub");
  mkdirSync(bin);
  writeFileSync(join(bin, "python3"), "#!/bin/sh\nexit 97\n");
  chmodSync(join(bin, "python3"), 0o755);
  const cli = spawnSync(
    process.execPath,
    [join(import.meta.dirname, "../cli.ts"), "launch", ...args],
    {
      cwd: ctx.cwd,
      env: { ...ctx.env, PATH: `${bin}:${ctx.env.PATH}`, AO_ENGINE: "ts", AO_ALLOW_PYTHON: "0" },
      encoding: "utf8",
    },
  );
  assert.equal(cli.status, py.status, cli.stdout + cli.stderr);
  assert.equal(cli.stdout, py.stdout);
  assert.equal(cli.stderr, py.stderr);
  rmSync(bin, { recursive: true });
  assert.deepEqual(tree(ctx.cwd), expected);
});

const SECONDARY_ASSETS = ASSETS.replace("id: codex", "id: codex-alt");
const SECONDARY_SPEC = SPEC.replace("codex:gpt-", "codex-alt:gpt-");

await test("a secondary Codex instance requires a profile even with CODEX_HOME", (t) => {
  const ctx = box(t, SECONDARY_SPEC, SECONDARY_ASSETS);
  const payload = join(ctx.cwd, "task.payload.json");
  const seed = () => writeFileSync(payload, STALE);
  seed();
  compare(
    { ...ctx, env: { ...ctx.env, CODEX_HOME: "./different-account" } },
    ["--harness", "codex"],
    1,
    seed,
  );
});

await test("Codex uses an absolute existing worktree and expands CODEX_HOME in the launch environment", (t) => {
  const root = box(t, SPEC);
  const worktree = join(root.cwd, "worktree with spaces");
  mkdirSync(worktree);
  writeFileSync(
    join(root.cwd, "task.launch.yaml"),
    SPEC + `workspace: { strategy: existing_worktree, worktree_path: "${worktree}" }\n`,
  );
  compare(
    { ...root, env: { ...root.env, CODEX_HOME: "~/different-account" } },
    ["--harness", "codex", "--codex-profile", "build"],
    0,
    () => rmSync(join(root.cwd, "task.payload.json")),
  );
});

const REVIEW_ASSETS =
  ASSETS +
  `  - id: claudeAgent
    status: ok
    groups:
      - name: g
        models: [claude-opus-5-5]
        status: ok
        used_percent: 10
        resets_at: 2030-01-02T00:00:00+00:00
`;
const REVIEW_SPEC = SPEC.replace(
  "role: implementer",
  "role: reviewer\nimplementer: gpt-6-2-sol",
).replace("[codex:gpt-6-2-sol]", "[codex:gpt-6-2-sol, claudeAgent:claude-opus-5-5]");

for (const [name, args, offer] of [
  ["no paths", [], "claudeAgent:claude-opus-5-5"],
  ["manual path is normalized", ["--paths", ".\\infra\\build.ts"], "codex:gpt-6-2-sol"],
] as const) {
  await test(`manual Review-skip: ${name}`, (t) => {
    const ctx = box(t, REVIEW_SPEC, REVIEW_ASSETS);
    mkdirSync(join(ctx.cwd, ".agents"));
    writeFileSync(
      join(ctx.cwd, ".agents/orchestration.md"),
      "- Review-skip: claudeAgent -> infra/**\n",
    );
    const payload = join(ctx.cwd, "task.payload.json");
    compare(ctx, args, 0, () => rmSync(payload));
    const got = JSON.parse(readFileSync(payload, "utf8")) as {
      modelSelection: { instanceId: string; model: string };
    };
    assert.equal(`${got.modelSelection.instanceId}:${got.modelSelection.model}`, offer);
  });
}

await test("deterministic execution defers leave the complete tree intact", (t) => {
  const ctx = box(t, SPEC);
  const link = join(ctx.cwd, "link");
  symlinkSync(join(ctx.cwd, "brief.txt"), link);
  const args = ["task.launch.yaml", ...NOW, "--out", "link"];
  const before = tree(ctx.cwd, true);
  assert.deepEqual(runLaunch(args, ctx), {
    status: "defer",
    reason: "explicit output target needs Python",
  });
  assert.deepEqual(tree(ctx.cwd, true), before);
  assert.deepEqual(runLaunch(["task.launch.yaml", ...NOW, "--out", ctx.assetsPath], ctx), {
    status: "defer",
    reason: "explicit output overlaps launch state",
  });
  assert.deepEqual(tree(ctx.cwd, true), before);
  assert.equal(
    runLaunch(
      [
        "task.launch.yaml",
        ...NOW,
        "--out",
        "new/path.json",
        "--harness",
        "codex",
        "--resume",
        "46b27a73-3e68-4aec-a356-44357cfc6365",
        "--run-resume",
        "continue",
      ],
      ctx,
    ).status,
    "defer",
  );
  assert.deepEqual(tree(ctx.cwd, true), before);
});

await test("manual launch from a subdirectory inherits Review-skip and Owner-language", (t) => {
  const root = box(t, REVIEW_SPEC, REVIEW_ASSETS);
  const git = spawnSync("git", ["init", "-q"], { cwd: root.cwd, env: root.env, encoding: "utf8" });
  assert.equal(git.status, 0, git.stderr);
  mkdirSync(join(root.cwd, ".agents"));
  writeFileSync(
    join(root.cwd, ".agents/orchestration.md"),
    "- Review-skip: claudeAgent -> infra/**\n- Owner-language: es\n",
  );
  const cwd = join(root.cwd, "nested");
  mkdirSync(cwd);
  writeFileSync(join(cwd, "task.launch.yaml"), REVIEW_SPEC);
  writeFileSync(join(cwd, "brief.txt"), "GOAL: Fix parser.\n");
  const payload = join(cwd, "task.payload.json");
  compare({ ...root, cwd }, ["--paths", "infra/build.ts", "--conversation-language", "fr"], 0, () =>
    rmSync(payload),
  );
  const output = readFileSync(payload, "utf8");
  assert.ok(output.includes("OWNER_LANGUAGE: es"));
  assert.ok(output.includes('"instanceId": "codex"'));
});

await test("invalid policy language falls through to conversation language", (t) => {
  const ctx = box(t, SPEC);
  mkdirSync(join(ctx.cwd, ".agents"));
  writeFileSync(join(ctx.cwd, ".agents/orchestration.md"), "- Owner-language: en_US\n");
  const payload = join(ctx.cwd, "task.payload.json");
  compare(ctx, ["--conversation-language", "fr"], 0, () => rmSync(payload));
  assert.ok(readFileSync(payload, "utf8").includes("OWNER_LANGUAGE: fr"));
});

function pythonLaunch(ctx: ReturnType<typeof box>, args: readonly string[]) {
  const result = spawnSync("python3", [skillFile("scripts/orch.py"), "launch", ...args], {
    cwd: ctx.cwd,
    env: ctx.env,
    encoding: "utf8",
  });
  assert.ifError(result.error);
  return result;
}

for (const home of ["~/quota", "./quota"]) {
  await test(`Codex discovery expands ${home} before deciding to transfer`, (t) => {
    const ctx = box(t, SPEC);
    ctx.env.CODEX_HOME = home;
    const dir = join(ctx.cwd, "quota/sessions/2026/11/26");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "rollout-exhausted.jsonl"),
      JSON.stringify({
        timestamp: NOW[1],
        payload: {
          type: "token_count",
          rate_limits: {
            primary: { used_percent: 100, window_minutes: 300, resets_at: "2026-11-26T14:00:00Z" },
          },
        },
      }) + "\n",
    );
    const args = ["task.launch.yaml", ...NOW, "--harness", "codex"];
    const before = tree(ctx.cwd, true);
    assert.deepEqual(runLaunch(args, ctx), {
      status: "defer",
      reason: "probe runs before launch resolution",
    });
    assert.deepEqual(tree(ctx.cwd, true), before);
    const py = pythonLaunch(ctx, args);
    assert.equal(py.status, 3, py.stdout + py.stderr);
  });
}

for (const flag of ["--out", "--paths"]) {
  for (const value of [" ", "\t"]) {
    await test(`${flag} matches Python's whitespace-only path diagnostic for ${JSON.stringify(value)}`, (t) => {
      const ctx = box(t, SPEC);
      const before = tree(ctx.cwd, true);
      const args = ["task.launch.yaml", ...NOW, flag, value];
      const py = pythonLaunch(ctx, args);
      assert.equal(py.status, 1, py.stdout + py.stderr);
      assert.ok(py.stdout.includes(`error: ${flag} requires a non-empty path`));
      assert.deepEqual(runLaunch(args, ctx), {
        status: "handled",
        exitCode: py.status,
        stdout: py.stdout,
        stderr: py.stderr,
      });
      assert.deepEqual(tree(ctx.cwd, true), before);
    });
  }
}

await test("Codex refusal defers before touching stale payload when the assets lock is unusable", (t) => {
  const ctx = box(t, SPEC + "workspace: { strategy: worktree, base: main }\n");
  const directory = join(ctx.cwd, ".config/agent-orchestration");
  mkdirSync(ctx.assetsPath + ".lock.sqlite"); // Unusable even when the test process runs as root.
  chmodSync(directory, 0o555);
  try {
    const args = ["task.launch.yaml", ...NOW, "--harness", "codex"];
    const payload = join(ctx.cwd, "task.payload.json");
    writeFileSync(payload, STALE);
    const before = tree(ctx.cwd, true);
    assert.deepEqual(runLaunch(args, ctx), {
      status: "defer",
      reason: "static probe assets lock needs Python",
    });
    assert.deepEqual(tree(ctx.cwd, true), before);
    const py = pythonLaunch(ctx, args);
    assert.equal(py.status, 1, py.stdout + py.stderr);
    assert.ok(py.stdout.includes("create the requested Git worktree"));
    assert.ok(py.stdout.includes("note: removed stale payload"));
  } finally {
    chmodSync(directory, 0o755);
  }
});
