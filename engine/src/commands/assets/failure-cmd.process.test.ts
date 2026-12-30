// Inventory (AC-16c failure command orchestrator):
// - Refusal routing: cls === "refusal" and refusalRecorded replay override
// - Non-refusal friction row parity + (event, repo, ref, error_hash) dedup
// - --known match/rerun/invalid, quota/reset, rate-limit (delay/TPM/repeat/stop)
// - infra, context-cap, tool (1st/2nd/capped), unknown, MAX_RETRIES stop, ok reset
// - --full detail lines, --dry-run no-write, --now without explicit ledger skip note
// - Unreadable provider note/actions, explicit --repo missing policy note, Repo-name unknown
// - Missing --role exit 1, harness & capability_field & provider_instance enrichment
// - Defer-before-write: zero output, no lockfile, unmutated ledger bytes, writeGuard clean
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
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
import test, { type TestContext } from "node:test";

import { resetWrite, writeGuard } from "../../slice-router/wrote.ts";
import { runFailureCommand } from "./entry-failure-cmd.ts";
import type { FailureEnv } from "./failure-args.ts";

const ORCH = join(import.meta.dirname, "../../../../skills/agent-orchestration/scripts/orch.py");
const HOST = "0123456789abcdef0123456789abcdef\n";
const NOW = "2026-06-15T12:00:00Z";
const BASE_ASSETS = "version: 1\nproviders:\n  - id: claude\n    status: ok\n";
const REFUSAL_ASSETS =
  "version: 1\npreferences:\n  refusal:\n    patterns:\n      '*':\n        - '^policy_block$'\nproviders:\n  - id: claude\n    status: ok\n";
const TPM_ASSETS = "version: 1\nproviders:\n  - id: claude\n    status: ok\n    tpm_limit: 1000\n";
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
  assets?: string | undefined;
  policy?: string | undefined;
  folder?: string;
  subdir?: boolean;
  repoName?: string | undefined;
};
type MatchOpts = BoxOpts & {
  seed?: Record<string, unknown>[];
  extraEnv?: Record<string, string>;
};

function makeBox(t: TestContext, opts?: BoxOpts): Box {
  const dir = mkdtempSync(join(tmpdir(), "ao-ac16c-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const [home, repo] = [join(dir, "home"), join(dir, opts?.folder ?? "repo")];
  const state = join(home, ".local/state/agent-orchestration");
  mkdirSync(state, { recursive: true });
  mkdirSync(join(repo, ".agents"), { recursive: true });
  writeFileSync(join(state, "host-id"), HOST, { mode: 0o600 });
  const assetsPath = join(home, "assets.yaml");
  writeFileSync(assetsPath, opts?.assets ?? BASE_ASSETS);
  const policyText =
    opts?.policy ?? `# Orchestration\n\n- Repo-name: ${opts?.repoName ?? "sample-repo"}\n`;
  if (policyText !== "") writeFileSync(join(repo, ".agents/orchestration.md"), policyText);
  const gitEnv = { ...process.env, HOME: home, GIT_CONFIG_NOSYSTEM: "1" };
  execFileSync("git", ["init", "-q", repo], { env: gitEnv });
  if (policyText === "" && opts?.folder === undefined) {
    execFileSync(
      "git",
      ["-C", repo, "remote", "add", "origin", "https://github.com/acme/sample-repo.git"],
      { env: gitEnv },
    );
  }
  const checkout = opts?.subdir === true ? join(repo, "src") : repo;
  if (opts?.subdir === true) mkdirSync(checkout);
  const env: FailureEnv = {
    cwd: repo,
    assetsPath,
    env: {
      PATH: process.env.PATH,
      HOME: home,
      LANG: "C.UTF-8",
      AGENT_ORCHESTRATION_ASSETS: assetsPath,
    },
    skillVersion: "0.144.6",
    durable: false,
  };
  return { dir, home, repo: checkout, assetsPath, ledger: join(home, "ledger.jsonl"), env };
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
      AO_ENGINE: "python",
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

await test("failure records a Unicode provider natively", (t) => {
  const box = makeBox(t);
  const result = runFailureCommand(
    [
      "boom",
      "--ref",
      "unicode-provider",
      "--role",
      "implementer",
      "--provider",
      "proveedor-é",
      "--ledger",
      box.ledger,
      "--repo",
      box.repo,
      "--now",
      NOW,
    ],
    box.env,
  );
  assert.equal(result.status, "handled");
  assert.equal(result.exitCode, 0);
  assert.equal(result.stderr, "");
  assert.equal(readRows(box.ledger).at(-1)?.provider, "proveedor-é");
});

await test("failure strips reference credentials before logging", (t) => {
  const box = makeBox(t);
  const result = runFailureCommand(
    [
      "boom",
      "--ref",
      "https://user:secret@example.com/acme/repo/issues/12?access_token=secret",
      "--role",
      "implementer",
      "--ledger",
      box.ledger,
      "--repo",
      box.repo,
      "--now",
      NOW,
    ],
    box.env,
  );
  assert.equal(result.status, "handled");
  assert.equal(result.exitCode, 0);
  assert.equal(
    result.stderr,
    "advisory: removed URL credentials or forge query/fragment from --ref\n",
  );
  assert.ok(!result.stdout.includes("secret"));
  assert.ok(!readFileSync(box.ledger, "utf8").includes("secret"));
  assert.equal(readRows(box.ledger).length, 1);
});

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

function assertMatchesPy(t: TestContext, argv: string[], opts?: MatchOpts) {
  const [tsBox, pyBox] = [makeBox(t, opts), makeBox(t, opts)];
  if (opts?.seed) {
    const body = opts.seed.map((r) => JSON.stringify(r)).join("\n") + "\n";
    writeFileSync(tsBox.ledger, body);
    writeFileSync(pyBox.ledger, body);
  }
  const tsEnv: FailureEnv = { ...tsBox.env, env: { ...tsBox.env.env, ...opts?.extraEnv } };
  resetWrite();
  const res = runFailureCommand([...argv, "--ledger", tsBox.ledger, "--repo", tsBox.repo], tsEnv);
  assert.equal(res.status, "handled", res.status === "defer" ? res.reason : "");
  const py = runPy(
    pyBox,
    [...argv, "--ledger", pyBox.ledger, "--repo", pyBox.repo],
    opts?.extraEnv,
  );
  assert.equal(res.exitCode, py.code, `stdout TS=${res.stdout} PY=${py.stdout}`);
  assert.equal(
    normPaths(res.stdout, tsBox, pyBox),
    normPaths(py.stdout, tsBox, pyBox),
    `args=${argv.join(" ")}`,
  );
  assert.equal(res.stderr, py.stderr);
  assert.deepEqual(readRows(tsBox.ledger).map(stripMeta), readRows(pyBox.ledger).map(stripMeta));
  return tsBox;
}

const completeRow = (ref: string, failure_class: string, outcome = "failed") => ({
  event: "complete",
  repo: "sample-repo",
  ref,
  role: "implementer",
  outcome,
  ...(outcome === "ok" ? {} : { failure_class }),
});

await test("refusal routing: cls refusal and refusalRecorded replay override match Python", (t) => {
  assertMatchesPy(
    t,
    [
      "finish_reason=policy_block",
      "--ref",
      "item-1",
      "--role",
      "implementer",
      "--provider",
      "claude",
      "--model",
      "claude-opus-5-5",
      "--run-id",
      "run-ref-1",
      "--now",
      NOW,
      "--full",
    ],
    { assets: REFUSAL_ASSETS },
  );
  assertMatchesPy(
    t,
    [
      "ordinary unknown boom",
      "--ref",
      "item-1",
      "--role",
      "implementer",
      "--provider",
      "claude",
      "--run-id",
      "run-ref-2",
      "--now",
      NOW,
    ],
    {
      assets: REFUSAL_ASSETS,
      seed: [
        {
          event: "friction",
          ts: "2026-06-15T11:55:00+00:00",
          repo: "sample-repo",
          ref: "item-1",
          category: "refusal",
          severity: "P2",
          role: "implementer",
          provider: "claude",
          provider_given: true,
          run_id: "run-ref-2",
          family: "anthropic",
          failure_class: "refusal",
        },
      ],
    },
  );
});

await test("non-refusal friction append, enrichment, dedup, and dry-run match Python", (t) => {
  const tsBox = assertMatchesPy(
    t,
    [
      "model does not support reasoning effort",
      "--ref",
      "item-2",
      "--role",
      "implementer",
      "--provider",
      "claude",
      "--now",
      NOW,
    ],
    { extraEnv: { AGENT_ORCHESTRATION_HARNESS: "t3" } },
  );
  const first = readRows(tsBox.ledger)[0];
  assert.equal(readRows(tsBox.ledger).length, 1);
  assert.equal(first?.capability_field, "effort");
  assert.equal(first.harness, "t3");
  assert.equal(first.provider_instance, "claude");
  assert.equal(first.component, "skill:agent-orchestration");
  const dup = runFailureCommand(
    [
      "model does not support reasoning effort",
      "--ref",
      "item-2",
      "--role",
      "implementer",
      "--provider",
      "claude",
      "--now",
      NOW,
      "--ledger",
      tsBox.ledger,
      "--repo",
      tsBox.repo,
    ],
    { ...tsBox.env, env: { ...tsBox.env.env, AGENT_ORCHESTRATION_HARNESS: "t3" } },
  );
  assert.equal(dup.status, "handled");
  assert.equal(dup.exitCode, 0);
  assert.equal(readRows(tsBox.ledger).length, 1);
  const dryBox = makeBox(t);
  const dryRes = runFailureCommand(
    [
      "ETIMEDOUT connecting",
      "--ref",
      "item-dry",
      "--role",
      "implementer",
      "--dry-run",
      "--now",
      NOW,
      "--ledger",
      dryBox.ledger,
      "--repo",
      dryBox.repo,
    ],
    dryBox.env,
  );
  assert.equal(dryRes.status, "handled");
  assert.equal(dryRes.exitCode, 0);
  assert.equal(existsSync(dryBox.ledger), false);
  assert.deepEqual(
    readdirSync(dryBox.home).filter((n) => n.includes(".lock")),
    [],
  );
});

await test("known, quota, rate-limit, infra, context-cap, tool, unknown, and stop match Python", (t) => {
  assertMatchesPy(t, [
    "flaky step",
    "--ref",
    "k1",
    "--role",
    "implementer",
    "--known",
    "flaky=>rerun",
    "--now",
    NOW,
    "--full",
  ]);
  assertMatchesPy(t, [
    "flaky step",
    "--ref",
    "k2",
    "--role",
    "implementer",
    "--known",
    "bad-no-arrow",
    "--now",
    NOW,
  ]);
  assertMatchesPy(t, [
    "quota exceeded; resets in 2 hours",
    "--ref",
    "q1",
    "--role",
    "implementer",
    "--now",
    NOW,
    "--full",
  ]);
  assertMatchesPy(t, ["quota reached", "--ref", "q2", "--role", "implementer", "--now", NOW]);
  assertMatchesPy(t, [
    "HTTP 503 bad gateway",
    "--ref",
    "i1",
    "--role",
    "implementer",
    "--now",
    NOW,
  ]);
  assertMatchesPy(t, [
    "context length exceeded",
    "--ref",
    "c1",
    "--role",
    "implementer",
    "--now",
    NOW,
  ]);
  assertMatchesPy(t, [
    "InputValidationError: bad arg",
    "--ref",
    "t1",
    "--role",
    "implementer",
    "--now",
    NOW,
  ]);
  assertMatchesPy(t, ["mystery crash", "--ref", "u1", "--role", "implementer", "--now", NOW]);
  assertMatchesPy(
    t,
    [
      "rate limit hit, 10000 tpm",
      "--ref",
      "r1",
      "--role",
      "implementer",
      "--provider",
      "claude",
      "--now",
      NOW,
    ],
    { assets: TPM_ASSETS },
  );
  assertMatchesPy(
    t,
    [
      "rate limit tpm exceeded, requested 2000, retry after 15s",
      "--ref",
      "r2",
      "--role",
      "implementer",
      "--provider",
      "claude",
      "--now",
      NOW,
    ],
    { assets: TPM_ASSETS },
  );
  assertMatchesPy(
    t,
    [
      "rate limit hit, tpm",
      "--ref",
      "r3",
      "--role",
      "implementer",
      "--provider",
      "claude",
      "--now",
      NOW,
    ],
    { assets: TPM_ASSETS, seed: [completeRow("r3", "rate-limit")] },
  );
  assertMatchesPy(
    t,
    [
      "rate limit hit, tpm",
      "--ref",
      "r4",
      "--role",
      "implementer",
      "--provider",
      "claude",
      "--now",
      NOW,
    ],
    {
      assets: TPM_ASSETS,
      seed: [completeRow("r4", "rate-limit"), completeRow("r4", "rate-limit")],
    },
  );
  assertMatchesPy(t, ["tool call failed", "--ref", "t2", "--role", "implementer", "--now", NOW], {
    seed: [completeRow("t2", "tool")],
  });
  assertMatchesPy(t, ["tool call failed", "--ref", "t3", "--role", "implementer", "--now", NOW], {
    assets: CAP_ASSETS,
    seed: [completeRow("t3", "tool")],
  });
  assertMatchesPy(t, ["mystery crash", "--ref", "u2", "--role", "implementer", "--now", NOW], {
    seed: [completeRow("u2", "unknown"), completeRow("u2", "unknown")],
  });
  assertMatchesPy(t, ["mystery crash", "--ref", "u3", "--role", "implementer", "--now", NOW], {
    seed: [completeRow("u3", "unknown"), completeRow("u3", "unknown"), completeRow("u3", "", "ok")],
  });
});

await test("unreadable provider, missing role, Repo-name unknown, missing policy note, --now skip", (t) => {
  assertMatchesPy(
    t,
    ["mystery crash", "--ref", "p1", "--role", "implementer", "--provider", "claude", "--now", NOW],
    { assets: "version: 1\nproviders:\n  - id: claude\n    groups: bad\n" },
  );
  assertMatchesPy(t, ["mystery crash", "--ref", "p2", "--now", NOW]);
  assertMatchesPy(t, ["mystery crash", "--ref", "p3", "--role", "implementer", "--now", NOW], {
    repoName: "unknown",
  });
  const [noPolBox, pyBox] = [makeBox(t, { policy: "" }), makeBox(t, { policy: "" })];
  const npArgs = [
    "mystery crash",
    "--ref",
    "np1",
    "--role",
    "implementer",
    "--dry-run",
    "--now",
    NOW,
  ];
  const noPolRes = runFailureCommand(
    [...npArgs, "--repo", noPolBox.repo, "--ledger", noPolBox.ledger],
    noPolBox.env,
  );
  const pyRes = runPy(pyBox, [...npArgs, "--repo", pyBox.repo, "--ledger", pyBox.ledger]);
  assert.equal(noPolRes.status, "handled");
  assert.equal(
    normPaths(noPolRes.stdout, noPolBox, pyBox),
    normPaths(pyRes.stdout, noPolBox, pyBox),
  );
  const skipBox = makeBox(t);
  const skipEnv: FailureEnv = {
    ...skipBox.env,
    env: { PATH: process.env.PATH, HOME: skipBox.home, LANG: "C.UTF-8" },
  };
  const skipArgs = [
    "mystery crash",
    "--ref",
    "sk1",
    "--role",
    "implementer",
    "--now",
    NOW,
    "--repo",
    skipBox.repo,
  ];
  const skipRes = runFailureCommand(skipArgs, skipEnv);
  const skipPy = runPy(skipBox, skipArgs, { AGENT_ORCHESTRATION_ASSETS: "" });
  assert.equal(skipRes.status, "handled");
  assert.equal(skipRes.stdout, skipPy.stdout);
  assert.equal(existsSync(skipBox.ledger), false);
});

const aliasAssets =
  CAP_ASSETS + "preferences:\n  ledger:\n    repo_aliases:\n      sample-repo: demo\n";
const aliasArgs = ["--ref", "alias", "--role", "implementer", "--now", NOW, "--full"];

await test("failure aliases policy names and counts previous names in retry history", (t) => {
  for (const [message, cls] of [
    ["boom", "unknown"],
    ["rate limit hit", "rate-limit"],
  ] as const) {
    const box = assertMatchesPy(t, [message, ...aliasArgs], {
      assets: aliasAssets,
      subdir: cls === "rate-limit",
      seed: [completeRow("alias", cls)],
    });
    assert.equal(readRows(box.ledger).at(-1)?.repo, "demo");
  }
});

await test("failure distinguishes a self-aliased worktree from an unmapped one", (t) => {
  for (const mapped of [true, false]) {
    const box = assertMatchesPy(t, ["boom", ...aliasArgs], {
      folder: "wt-123",
      policy: "",
      assets: aliasAssets + (mapped ? "      wt-123: wt-123\n" : ""),
    });
    assert.equal(readRows(box.ledger).at(-1)?.repo, mapped ? "wt-123" : undefined);
    if (!mapped) assert.equal(existsSync(box.ledger), false);
  }
});

await test("failure classifies terminal error text and records Python evidence", (t) => {
  for (const [message, cls] of [
    ["Error:\tconnection reset by peer", "infra"],
    ["\x1b[31mError: tool crashed\x1b[0m", "unknown"],
    ["Erreur\u00a0: tool crashed", "unknown"],
  ] as const) {
    const box = assertMatchesPy(t, [
      message,
      "--ref",
      "terminal",
      "--role",
      "implementer",
      "--now",
      NOW,
    ]);
    assert.equal(readRows(box.ledger).at(-1)?.failure_class, cls);
  }
});

await test("refusal skips a non-object row and a torn final row like Python", (t) => {
  const opts = { assets: REFUSAL_ASSETS };
  const native = makeBox(t, opts);
  const python = makeBox(t, opts);
  const prior = JSON.stringify({
    event: "friction",
    category: "refusal",
    repo: "sample-repo",
    ref: "d9",
    role: "implementer",
    provider: "claude",
    run_id: "run-before",
  });
  const initial = `[1]\n[NaN]\n${prior}\n{"event":"x", truncated`;
  for (const box of [native, python]) writeFileSync(box.ledger, initial);
  const argv = [
    "finish_reason=policy_block",
    "--ref",
    "d9",
    "--role",
    "implementer",
    "--provider",
    "claude",
    "--run-id",
    "run-c",
    "--now",
    NOW,
    "--full",
  ];
  const result = runFailureCommand(
    [...argv, "--ledger", native.ledger, "--repo", native.repo],
    native.env,
  );
  const expected = runPy(python, [...argv, "--ledger", python.ledger, "--repo", python.repo]);
  assert.equal(result.status, "handled");
  assert.equal(result.exitCode, 0);
  assert.equal(expected.code, 0);
  assert.equal(
    normPaths(result.stdout, native, python),
    normPaths(expected.stdout, native, python),
  );
  assert.equal(result.stderr, expected.stderr);
  const appended = (box: Box) => {
    const raw = readFileSync(box.ledger, "utf8");
    assert.ok(raw.startsWith(initial + "\n"));
    return stripMeta(JSON.parse(raw.slice(initial.length).trim()) as Record<string, unknown>);
  };
  assert.deepEqual(appended(native), appended(python));
});

await test("defer-before-write emits zero output, no lockfile, unmutated ledger, clean writeGuard", (t) => {
  const cases: {
    name: string;
    argv: string[];
    assets?: string;
    policy?: string;
  }[] = [
    {
      name: "unsupported alias",
      argv: ["boom", "--ref", "d1", "--role", "implementer"],
      assets: aliasAssets + "      '🚀': demo\n",
    },
    {
      name: "catalog",
      argv: ["boom", "--ref", "d2", "--role", "implementer", "--catalog", "/tmp/cat.yaml"],
    },
    {
      name: "bad-now",
      argv: ["boom", "--ref", "d3", "--role", "implementer", "--now", "yesterday"],
    },
  ];
  for (const c of cases) {
    const box = makeBox(t, { assets: c.assets, policy: c.policy });
    const initial = '{"event":"note","ref":"seed"}\n';
    writeFileSync(box.ledger, initial);
    resetWrite();
    const res = runFailureCommand([...c.argv, "--ledger", box.ledger, "--repo", box.repo], box.env);
    assert.equal(res.status, "defer", `${c.name}: ${JSON.stringify(res)}`);
    assert.equal(JSON.stringify(res).includes("credential"), false);
    assert.equal(readFileSync(box.ledger, "utf8"), initial, `${c.name}: ledger mutated`);
    assert.deepEqual(
      readdirSync(box.home).filter((n) => n.includes(".lock")),
      [],
      `${c.name}: lockfile created`,
    );
    assert.equal(writeGuard(["failure"]), undefined, `${c.name}: writeGuard tripped`);
  }
});

await test("failure records the provider alias and canonical instance like Python", (t) => {
  const assets = BASE_ASSETS + "    aliases: [local-worker]\n";
  const box = assertMatchesPy(t, ["boom", ...aliasArgs, "--provider", "local-worker"], { assets });
  const row = readRows(box.ledger).at(-1);
  assert.equal(row?.provider, "local-worker");
  assert.equal(row.provider_instance, "claude");
});
