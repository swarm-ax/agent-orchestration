// Differential red-first tests for Row A5 failure-1 real-host config/policy blockers (#618).
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { resetWrite } from "../../slice-router/wrote.ts";
import { runFailureCommand } from "./entry-failure-cmd.ts";
import type { FailureEnv } from "./failure-args.ts";

const ORCH = join(import.meta.dirname, "../../../../skills/agent-orchestration/scripts/orch.py");
const HOST = "0123456789abcdef0123456789abcdef\n";
const NOW = "2026-06-15T12:00:00Z";
const BASE_ASSETS = "version: 1\nproviders:\n  - id: claude\n    status: ok\n";
const CAP_ASSETS =
  "version: 1\nproviders:\n  - id: claude\n    status: ok\n    max_concurrent: 2\n";

type Box = {
  dir: string;
  home: string;
  repo: string;
  assetsPath: string;
  ledger: string;
  env: FailureEnv;
};
type BoxOpts = {
  assets?: string;
  localCatalog?: string;
  catalog?: string;
  policy?: string;
  extraEnv?: Record<string, string>;
  seed?: Record<string, unknown>[];
};

function makeBox(t: TestContext, opts?: BoxOpts): Box {
  const dir = mkdtempSync(join(tmpdir(), "ao-failure-1-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const [home, repo] = [join(dir, "home"), join(dir, "repo")];
  const state = join(home, ".local/state/agent-orchestration");
  mkdirSync(state, { recursive: true });
  mkdirSync(join(repo, ".agents"), { recursive: true });
  writeFileSync(join(state, "host-id"), HOST, { mode: 0o600 });
  const assetsPath = join(home, "assets.yaml");
  writeFileSync(assetsPath, opts?.assets ?? BASE_ASSETS);
  if (opts?.localCatalog !== undefined) {
    writeFileSync(join(home, "catalog.local.yaml"), opts.localCatalog);
  }
  if (opts?.catalog !== undefined) {
    writeFileSync(join(repo, "café.yaml"), opts.catalog);
    const nested = join(home, "catalogs", "nested");
    mkdirSync(nested, { recursive: true });
    writeFileSync(join(home, "catalogs", "catalog.yaml"), opts.catalog);
    symlinkSync(nested, join(repo, "linked"));
  }
  const policyText = opts?.policy ?? "# Orchestration\n\n- Repo-name: sample-repo\n";
  writeFileSync(join(repo, ".agents/orchestration.md"), policyText);
  execFileSync("git", ["init", "-q", repo], {
    env: { ...process.env, HOME: home, GIT_CONFIG_NOSYSTEM: "1" },
  });
  const ledger = join(home, "ledger.jsonl");
  if (opts?.seed) {
    writeFileSync(ledger, opts.seed.map((r) => JSON.stringify(r)).join("\n") + "\n");
  }
  const env: FailureEnv = {
    cwd: repo,
    assetsPath,
    env: {
      PATH: process.env.PATH,
      HOME: home,
      LANG: "C.UTF-8",
      AGENT_ORCHESTRATION_ASSETS: assetsPath,
      ...opts?.extraEnv,
    },
    skillVersion: "0.144.6",
    durable: false,
  };
  return { dir, home, repo, assetsPath, ledger, env };
}

function runPy(box: Box, argv: string[], extraEnv?: Record<string, string>) {
  const res = spawnSync("python3", ["-I", "-B", ORCH, "failure", ...argv], {
    cwd: box.repo,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      HOME: box.home,
      LANG: "C.UTF-8",
      AGENT_ORCHESTRATION_ASSETS: box.assetsPath,
      ...extraEnv,
    },
  });
  return { code: res.status ?? -1, stdout: res.stdout, stderr: res.stderr };
}

const readRows = (path: string): Record<string, unknown>[] =>
  existsSync(path)
    ? readFileSync(path, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l) as Record<string, unknown>)
    : [];

const stripMeta = (row: Record<string, unknown>): Record<string, unknown> => {
  const { idempotency_key: _i, skill_version: _s, ...rest } = row;
  return rest;
};

const normPaths = (s: string, tsBox: Box, pyBox: Box): string =>
  s
    .replaceAll(tsBox.repo, "<REPO>")
    .replaceAll(pyBox.repo, "<REPO>")
    .replaceAll(tsBox.assetsPath, "<ASSETS>")
    .replaceAll(pyBox.assetsPath, "<ASSETS>");

function assertMatchesPy(t: TestContext, argv: string[], opts?: BoxOpts, rawLedger = false) {
  const [tsBox, pyBox] = [makeBox(t, opts), makeBox(t, opts)];
  resetWrite();
  const res = runFailureCommand(
    [...argv, "--ledger", tsBox.ledger, "--repo", tsBox.repo],
    tsBox.env,
  );
  assert.equal(res.status, "handled", res.status === "defer" ? res.reason : "");
  const py = runPy(
    pyBox,
    [...argv, "--ledger", pyBox.ledger, "--repo", pyBox.repo],
    opts?.extraEnv,
  );
  assert.equal(res.exitCode, py.code, `TS=${res.stdout} PY=${py.stdout}`);
  assert.equal(
    normPaths(res.stdout, tsBox, pyBox),
    normPaths(py.stdout, tsBox, pyBox),
    `args=${argv.join(" ")}`,
  );
  assert.equal(res.stderr, py.stderr);
  if (!rawLedger) {
    assert.deepEqual(readRows(tsBox.ledger).map(stripMeta), readRows(pyBox.ledger).map(stripMeta));
  }
  return { tsBox, pyBox };
}

await test("custom catalog and its local overlay classify refusals ahead of --known", (t) => {
  const opts = {
    catalog: "models: []\nrefusal_patterns:\n  '*': [custom_block]\n",
    localCatalog: "models: []\nrefusal_patterns:\n  '*': [local_block]\n",
  };
  for (const [code, catalog] of [
    ["custom_block", "café.yaml"],
    ["local_block", "linked/../catalog.yaml"],
  ]) {
    const { tsBox } = assertMatchesPy(
      t,
      [
        "finish_reason=" + code,
        "--ref",
        "custom-catalog",
        "--role",
        "implementer",
        "--provider",
        "claude",
        "--now",
        NOW,
        "--catalog=" + catalog,
        "--known",
        "block=>rerun",
      ],
      opts,
    );
    assert.equal(readRows(tsBox.ledger)[0]?.failure_class, "refusal");
  }
});

await test("repo Known failures honors leading Python flags and keeps the first match", (t) => {
  const { tsBox } = assertMatchesPy(
    t,
    ["out of tokens", "--ref", "known", "--role", "implementer", "--now", NOW],
    {
      policy:
        "# Orchestration\n\n- Repo-name: sample-repo\n- Known failures: /(?i)(?s)OUT OF TOKENS/ => `retry-cache`; /tokens/ => rerun\n",
    },
  );
  assert.equal(readRows(tsBox.ledger)[0]?.failure_class, "infra");
});

await test("catalog.local.yaml refusal_patterns match Python and refusal_text_patterns are ignored", (t) => {
  const localCatalog = [
    "refusal_patterns:",
    "  '*':",
    "    - '^local_block$'",
    "refusal_text_patterns:",
    "  '*':",
    "    - 'ignored free text'",
    "models: []",
    "",
  ].join("\n");
  assertMatchesPy(
    t,
    [
      "finish_reason=local_block",
      "--ref",
      "cat-1",
      "--role",
      "implementer",
      "--provider",
      "claude",
      "--run-id",
      "run-cat-1",
      "--now",
      NOW,
      "--full",
    ],
    { localCatalog },
  );
  assertMatchesPy(
    t,
    ["ignored free text error", "--ref", "cat-2", "--role", "implementer", "--now", NOW],
    { localCatalog },
  );
});

await test("repo policy Known failures, Refusal, and Ledger overrides match Python", (t) => {
  const policy = [
    "# Orchestration",
    "",
    "- Repo-name: sample-repo",
    "- Known failures: /flaky\\/net/ => rerun; /cache-miss/ => `pnpm cache clear`; bad-entry => rerun",
    '- Refusal: {"retries": 0, "reword_first": false, "max_families": 3}',
    '- Ledger: {"friction_default_category": "no-ops", "friction_default_severity": "P1"}',
    "",
  ].join("\n");
  assertMatchesPy(
    t,
    ["hit flaky/net error", "--ref", "pol-1", "--role", "implementer", "--now", NOW, "--full"],
    { policy },
  );
  assertMatchesPy(
    t,
    ["got cache-miss today", "--ref", "pol-2", "--role", "implementer", "--now", NOW],
    { policy },
  );
  assertMatchesPy(t, ["mystery crash", "--ref", "pol-3", "--role", "implementer", "--now", NOW], {
    policy,
  });
  assertMatchesPy(
    t,
    [
      "finish_reason=repo_block",
      "--ref",
      "pol-4",
      "--role",
      "implementer",
      "--provider",
      "claude",
      "--run-id",
      "run-pol-4",
      "--now",
      NOW,
      "--full",
    ],
    {
      policy,
      assets:
        "version: 1\npreferences:\n  refusal:\n    patterns:\n      '*':\n        - '^repo_block$'\nproviders:\n  - id: claude\n    status: ok\n",
    },
  );
});

await test("invalid known key drops entire Refusal or Ledger repo override matching Python", (t) => {
  const policy = [
    "# Orchestration",
    "",
    "- Repo-name: sample-repo",
    '- Refusal: {"retries": 0, "max_families": "bad"}',
    '- Ledger: {"friction_default_category": "no-ops", "daily_timezone": "Not/A_Zone"}',
    "",
  ].join("\n");
  assertMatchesPy(t, ["mystery crash", "--ref", "inv-1", "--role", "implementer", "--now", NOW], {
    policy,
  });
  assertMatchesPy(
    t,
    [
      "finish_reason=repo_block",
      "--ref",
      "inv-2",
      "--role",
      "implementer",
      "--provider",
      "claude",
      "--run-id",
      "run-inv-2",
      "--now",
      NOW,
    ],
    {
      policy,
      assets:
        "version: 1\npreferences:\n  refusal:\n    retries: 2\n    patterns:\n      '*':\n        - '^repo_block$'\nproviders:\n  - id: claude\n    status: ok\n",
    },
  );
});

await test("harness refusal overlay merges over base preferences matching Python", (t) => {
  const assets = [
    "version: 1",
    "providers:",
    "  - id: claude",
    "    status: ok",
    "preferences:",
    "  refusal:",
    "    retries: 1",
    "    patterns:",
    "      '*':",
    "        - '^base_block$'",
    "      claude:",
    "        - '^claude_base$'",
    "harnesses:",
    "  t3:",
    "    preferences:",
    "      refusal:",
    "        retries: 0",
    "        patterns:",
    "          '*':",
    "            - '^t3_block$'",
    "",
  ].join("\n");
  const extraEnv = { T3CODE_THREAD_ID: "thread-ov" };
  assertMatchesPy(
    t,
    [
      "finish_reason=t3_block",
      "--ref",
      "ov-1",
      "--role",
      "implementer",
      "--provider",
      "claude",
      "--run-id",
      "run-ov-1",
      "--now",
      NOW,
      "--full",
    ],
    { assets, extraEnv },
  );
  assertMatchesPy(
    t,
    [
      "finish_reason=claude_base",
      "--ref",
      "ov-2",
      "--role",
      "implementer",
      "--provider",
      "claude",
      "--run-id",
      "run-ov-2",
      "--now",
      NOW,
    ],
    { assets, extraEnv },
  );
  assertMatchesPy(
    t,
    [
      "finish_reason=base_block",
      "--ref",
      "ov-3",
      "--role",
      "implementer",
      "--provider",
      "claude",
      "--run-id",
      "run-ov-3",
      "--now",
      NOW,
    ],
    { assets, extraEnv },
  );
});

await test("quota_reset_timezone (non-UTC), explicit zone, newline fallback, and DST match Python", (t) => {
  const nyAssets =
    "version: 1\npreferences:\n  quota_reset_timezone: America/New_York\nproviders:\n  - id: claude\n    status: ok\n";
  assertMatchesPy(
    t,
    [
      "quota exceeded; resets at 3pm",
      "--ref",
      "tz-1",
      "--role",
      "implementer",
      "--now",
      NOW,
      "--full",
    ],
    { assets: nyAssets },
  );
  assertMatchesPy(
    t,
    [
      "quota exceeded; resets at 7am",
      "--ref",
      "tz-2",
      "--role",
      "implementer",
      "--now",
      NOW,
      "--full",
    ],
    { assets: nyAssets },
  );
  assertMatchesPy(
    t,
    ["quota exceeded\nresets at 4pm\nmore", "--ref", "tz-3", "--role", "implementer", "--now", NOW],
    { assets: nyAssets },
  );
  assertMatchesPy(
    t,
    [
      "quota exceeded; resets at 2:30am",
      "--ref",
      "tz-dst",
      "--role",
      "implementer",
      "--now",
      "2026-03-08T05:00:00Z",
      "--full",
    ],
    { assets: nyAssets },
  );
  assertMatchesPy(t, [
    "quota exceeded; resets 2026-12-01 08:30 (America/New_York)",
    "--ref",
    "tz-exp",
    "--role",
    "implementer",
    "--now",
    NOW,
    "--full",
  ]);
  assertMatchesPy(
    t,
    ["quota exceeded; resets at 3pm", "--ref", "tz-bad", "--role", "implementer", "--now", NOW],
    {
      assets:
        "version: 1\npreferences:\n  quota_reset_timezone: '+05:00'\nproviders:\n  - id: claude\n    status: ok\n",
    },
  );
});

await test("tilde paths in --repo (expanduser) and --assets (literal ~) match Python", (t) => {
  const [tsBox, pyBox] = [makeBox(t), makeBox(t)];
  // --repo expands ~ via HOME
  const homeRepoTs = join(tsBox.home, "tilde-repo");
  const homeRepoPy = join(pyBox.home, "tilde-repo");
  for (const [box, dir] of [
    [tsBox, homeRepoTs],
    [pyBox, homeRepoPy],
  ] as const) {
    mkdirSync(join(dir, ".agents"), { recursive: true });
    writeFileSync(join(dir, ".agents/orchestration.md"), "# O\n\n- Repo-name: home-repo\n");
    execFileSync("git", ["init", "-q", dir], {
      env: { ...process.env, HOME: box.home, GIT_CONFIG_NOSYSTEM: "1" },
    });
  }
  const repoArgv = [
    "boom",
    "--ref",
    "tilde-r",
    "--role",
    "implementer",
    "--repo",
    "~/tilde-repo",
    "--now",
    NOW,
    "--dry-run",
  ];
  resetWrite();
  const tsRepoRes = runFailureCommand([...repoArgv, "--ledger", tsBox.ledger], tsBox.env);
  assert.equal(tsRepoRes.status, "handled", tsRepoRes.status === "defer" ? tsRepoRes.reason : "");
  const pyRepoRes = runPy(pyBox, [...repoArgv, "--ledger", pyBox.ledger]);
  assert.equal(tsRepoRes.exitCode, pyRepoRes.code);
  assert.equal(tsRepoRes.stdout, pyRepoRes.stdout);

  // --assets does NOT expand ~ in Python; it opens <cwd>/~/sub/assets.yaml
  const assetsBody =
    "version: 1\npreferences:\n  refusal:\n    patterns:\n      '*':\n        - '^lit_tilde$'\nproviders:\n  - id: claude\n    status: ok\n";
  for (const box of [tsBox, pyBox]) {
    const litDir = join(box.repo, "~", "sub");
    mkdirSync(litDir, { recursive: true });
    writeFileSync(join(litDir, "assets.yaml"), assetsBody);
  }
  const assetsArgv = [
    "finish_reason=lit_tilde",
    "--ref",
    "tilde-a",
    "--role",
    "implementer",
    "--provider",
    "claude",
    "--run-id",
    "run-ta",
    "--assets",
    "~/sub/assets.yaml",
    "--now",
    NOW,
    "--dry-run",
  ];
  resetWrite();
  const tsAssetsRes = runFailureCommand(
    [...assetsArgv, "--ledger", tsBox.ledger, "--repo", tsBox.repo],
    tsBox.env,
  );
  assert.equal(
    tsAssetsRes.status,
    "handled",
    tsAssetsRes.status === "defer" ? tsAssetsRes.reason : "",
  );
  const pyAssetsRes = runPy(pyBox, [...assetsArgv, "--ledger", pyBox.ledger, "--repo", pyBox.repo]);
  assert.equal(tsAssetsRes.exitCode, pyAssetsRes.code);
  assert.equal(tsAssetsRes.stdout, pyAssetsRes.stdout);
});

await test("instance-limit active_role resolves unique active role and handles ambiguity/expiry/corrupt rows", (t) => {
  const sel = (ts: string, role?: string, ref = "cap-1") => ({
    ts,
    event: "select",
    repo: "sample-repo",
    ref,
    ...(role !== undefined ? { role } : {}),
    provider: "claude",
  });
  const close = (ts: string, event: "complete" | "instance-hold", role: string, ref = "cap-1") => ({
    ts,
    event,
    repo: "sample-repo",
    ref,
    role,
    ...(event === "complete" ? { outcome: "ok" } : {}),
  });

  // Unique active reviewer selection -> resolves reviewer
  assertMatchesPy(t, ["boom", "--ref", "cap-1", "--now", NOW], {
    assets: CAP_ASSETS,
    seed: [sel("2026-06-15T10:00:00Z", "reviewer")],
  });
  // Ambiguous (two active roles) -> exit 1 asking for --role
  assertMatchesPy(t, ["boom", "--ref", "cap-2", "--now", NOW], {
    assets: CAP_ASSETS,
    seed: [
      sel("2026-06-15T10:00:00Z", "implementer", "cap-2"),
      sel("2026-06-15T10:05:00Z", "reviewer", "cap-2"),
    ],
  });
  // Completed role leaves only one active role
  assertMatchesPy(t, ["boom", "--ref", "cap-3", "--now", NOW], {
    assets: CAP_ASSETS,
    seed: [
      sel("2026-06-15T09:00:00Z", "implementer", "cap-3"),
      close("2026-06-15T09:30:00Z", "complete", "implementer", "cap-3"),
      sel("2026-06-15T10:00:00Z", "reviewer", "cap-3"),
    ],
  });
  // instance-hold clears active selection
  assertMatchesPy(t, ["boom", "--ref", "cap-4", "--now", NOW], {
    assets: CAP_ASSETS,
    seed: [
      sel("2026-06-15T10:00:00Z", "reviewer", "cap-4"),
      close("2026-06-15T10:30:00Z", "instance-hold", "reviewer", "cap-4"),
    ],
  });
  // Expired selection (>= 24h)
  assertMatchesPy(t, ["boom", "--ref", "cap-5", "--now", NOW], {
    assets: CAP_ASSETS,
    seed: [sel("2026-06-14T12:00:00Z", "reviewer", "cap-5")],
  });
  // Selection row omitting raw role field returns None -> exit 1
  assertMatchesPy(t, ["boom", "--ref", "cap-6", "--now", NOW], {
    assets: CAP_ASSETS,
    seed: [sel("2026-06-15T10:00:00Z", undefined, "cap-6")],
  });
  // Corrupt ledger row -> Python catches ValueError, returns None -> exit 1
  const [tsBox, pyBox] = [makeBox(t, { assets: CAP_ASSETS }), makeBox(t, { assets: CAP_ASSETS })];
  const corrupt =
    JSON.stringify(sel("2026-06-15T10:00:00Z", "reviewer", "cap-7")) + "\n{bad json\n";
  writeFileSync(tsBox.ledger, corrupt);
  writeFileSync(pyBox.ledger, corrupt);
  resetWrite();
  const tsRes = runFailureCommand(
    ["boom", "--ref", "cap-7", "--now", NOW, "--ledger", tsBox.ledger, "--repo", tsBox.repo],
    tsBox.env,
  );
  assert.equal(tsRes.status, "handled", tsRes.status === "defer" ? tsRes.reason : "");
  const pyRes = runPy(pyBox, [
    "boom",
    "--ref",
    "cap-7",
    "--now",
    NOW,
    "--ledger",
    pyBox.ledger,
    "--repo",
    pyBox.repo,
  ]);
  assert.equal(tsRes.exitCode, pyRes.code);
  assert.equal(tsRes.stdout, pyRes.stdout);
});

const RESET_FLAGS = "--ref r1 --role implementer --provider claude --dry-run --now".split(" ");
const resetArgv = (message: string, now: string) => [message, ...RESET_FLAGS, now];

function assertDefers(t: TestContext, argv: string[], opts?: BoxOpts, ledger?: string) {
  const box = makeBox(t, opts);
  if (ledger !== undefined) writeFileSync(box.ledger, ledger);
  resetWrite();
  const res = runFailureCommand([...argv, "--ledger", box.ledger, "--repo", box.repo], box.env);
  assert.equal(res.status, "defer", res.status === "handled" ? res.stdout : "");
}

await test("a Known failures regex the engine cannot compile, or a wall time in a DST gap, defers", (t) => {
  assertDefers(t, resetArgv("foo", NOW), {
    policy: "# Orchestration\n\n- Repo-name: sample-repo\n- Known failures: /(?x)f o o/ => rerun\n",
  });
  for (const when of [
    "2026-03-08 02:30 (America/New_York)",
    "Oct 4 at 2:15am (Australia/Lord_Howe)",
  ])
    assertDefers(t, resetArgv(`quota exceeded; resets ${when}`, NOW));
});

await test("a NaN ledger row defers instead of asking for --role", (t) => {
  const row =
    '{"ts":"2026-06-15T10:00:00Z","event":"select","repo":"sample-repo","ref":"cap-8","role":"reviewer","x":NaN}\n';
  assertDefers(t, ["boom", "--ref", "cap-8", "--now", NOW], { assets: CAP_ASSETS }, row);
});

await test("reset zones and years follow Python: no-zone parentheses, inferred year, fold", (t) => {
  assertMatchesPy(t, resetArgv("quota exceeded (openai/gpt); resets 2026-12-01 08:30", NOW));
  for (const [when, now] of [
    ["Jan 1 at 2am (Europe/London)", "2026-12-31T23:30:00-08:00"],
    ["Nov 1 at 1:30 (America/New_York)", "2026-12-31T23:30:00-08:00"],
    ["Nov 1 at 1:30 (America/New_York)", "2026-11-01T01:10:00-05:00"],
    ["Nov 1 at 1:30 (America/New_York)", NOW],
    ["2026-12-01 08:30 (America/New_York); request_time=2026-06-15T12:00:00Z", NOW],
  ] as const)
    assertMatchesPy(t, resetArgv(`quota exceeded; resets ${when}`, now));
});
