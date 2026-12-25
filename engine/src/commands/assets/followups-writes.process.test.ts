// Differential tests for Row A5 followups-1a real-host write blockers (#618).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { pythonRegex } from "../../parity/regex.ts";
import { runFollowups } from "./entry.ts";

const ENTRY_TOK_RE = pythonRegex(String.raw`--entry ([0-9a-f]{16}(?:-\d+-of-\d+)?)`);
const ENTRY_2OF2_RE = pythonRegex(String.raw`--entry ([0-9a-f]{16}-2-of-2)`);
const ONE_OF_TWO_RE = pythonRegex(String.raw`-1-of-2`);
const REPO_ROOT = new URL("../../../../", import.meta.url).pathname;
const ORCH_PY = join(REPO_ROOT, "skills/agent-orchestration/scripts/orch.py");
const NOW = "2026-12-25T10:20:30+00:00";
const fu = (a: string, l: string, ...rest: string[]) => [
  "followups",
  ...rest,
  "--assets",
  a,
  "--ledger",
  l,
  "--now",
  NOW,
];

const BASE = [
  "version: 1",
  "updated: 2026-12-01T00:00:00+00:00",
  "providers:",
  "  - id: codex",
  "    status: ok",
  "followups:",
  "  - kind: ui-review",
  "    ref: task-active",
  "    needs: ui-ux-review",
  "    recorded_at: 2026-12-24T00:00:00+00:00",
  "  - kind: resume",
  "    ref: task-old",
  "    needs: any",
  "    on_recovery: true",
  "    recorded_at: 2026-12-01T00:00:00+00:00",
  "",
].join("\n");

const AMBIGUOUS = [
  "version: 1",
  "updated: 2026-12-01T00:00:00+00:00",
  "providers:",
  "  - id: codex",
  "    status: ok",
  "followups:",
  "  - kind: ui-review",
  "    ref: dup-ref",
  "    needs: ui-ux-review",
  "    thread: t-one",
  "    recorded_at: 2026-12-20T00:00:00+00:00",
  "  - kind: preferred-review",
  "    ref: dup-ref",
  "    needs: code-review",
  "    thread: t-two",
  "    recorded_at: 2026-12-21T00:00:00+00:00",
  "",
].join("\n");

const IDENTICAL = [
  "version: 1",
  "updated: 2026-12-01T00:00:00+00:00",
  "providers:",
  "  - id: codex",
  "    status: ok",
  "followups:",
  "  - kind: ui-review",
  "    ref: same-ref",
  "    needs: ui-ux-review",
  "    recorded_at: 2026-12-20T00:00:00+00:00",
  "  - kind: ui-review",
  "    ref: same-ref",
  "    needs: ui-ux-review",
  "    recorded_at: 2026-12-20T00:00:00+00:00",
  "",
].join("\n");

function sandbox(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "a5-fu1a-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const readOpt = (p: string) => (existsSync(p) ? readFileSync(p, "utf8") : undefined);

function runPy(home: string, args: string[], extraEnv?: NodeJS.ProcessEnv) {
  const p = spawnSync("python3", [ORCH_PY, ...args], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      HOME: home,
      TMPDIR: home,
      AGENT_ORCHESTRATION_ENGINE: "python",
      NO_COLOR: "1",
      ...extraEnv,
    },
  });
  return { status: p.status ?? -1, stdout: p.stdout, stderr: p.stderr };
}

function diff(
  t: TestContext,
  seed: string | undefined,
  mkArgs: (a: string, l: string) => string[],
  opts?: { env?: NodeJS.ProcessEnv },
) {
  const pyHome = sandbox(t);
  const enHome = sandbox(t);
  const [pyA, enA] = [join(pyHome, "assets.yaml"), join(enHome, "assets.yaml")];
  const [pyL, enL] = [join(pyHome, "ledger.jsonl"), join(enHome, "ledger.jsonl")];
  if (seed !== undefined) {
    writeFileSync(pyA, seed, { mode: 0o600 });
    writeFileSync(enA, seed, { mode: 0o600 });
  }
  const py = runPy(pyHome, mkArgs(pyA, pyL), opts?.env);
  const en = runFollowups(mkArgs(enA, enL), { home: enHome, env: { HOME: enHome, ...opts?.env } });
  assert.equal(en.status, "handled", `expected handled, got ${JSON.stringify(en)}`);
  assert.equal(en.exitCode, py.status, `exit mismatch\npy: ${py.stdout}\nen: ${en.stdout}`);
  assert.equal(en.stderr, py.stderr, "stderr mismatch");
  assert.equal(
    en.stdout.replaceAll(enHome, "<HOME>"),
    py.stdout.replaceAll(pyHome, "<HOME>"),
    "stdout mismatch",
  );
  assert.equal(readOpt(enA), readOpt(pyA), "assets.yaml mismatch");
  return { py, en };
}

await test("done on ambiguous ref prints choices then --entry clears selected followup", (t) => {
  const { py } = diff(t, AMBIGUOUS, (a, l) => fu(a, l, "--done", "dup-ref"));
  const token = ENTRY_TOK_RE.exec(py.stdout)?.[1];
  assert.ok(token !== undefined && token !== "", py.stdout);
  diff(t, AMBIGUOUS, (a, l) => fu(a, l, "--done", "dup-ref", "--entry", token));
  diff(t, AMBIGUOUS, (a, l) => fu(a, l, "--done", "dup-ref", "--entry", "deadbeefdeadbeef"));
  diff(t, AMBIGUOUS, (a, l) => fu(a, l, "--done", "missing", "--entry", token));
});

await test("done on identical duplicate followups disambiguates with -1-of-2 / -2-of-2", (t) => {
  const { py } = diff(t, IDENTICAL, (a, l) => fu(a, l, "--done", "same-ref"));
  assert.ok(ONE_OF_TWO_RE.test(py.stdout), py.stdout);
  const token = ENTRY_2OF2_RE.exec(py.stdout)?.[1];
  assert.ok(token !== undefined && token !== "", py.stdout);
  diff(t, IDENTICAL, (a, l) => fu(a, l, "--done", "same-ref", "--entry", token));
});

await test("rekey handles unique, missing, conflict, invalid args, and missing assets", (t) => {
  diff(t, BASE, (a, l) => fu(a, l, "--rekey", "task-active", "--ref", "org/repo#42"));
  diff(t, BASE, (a, l) => fu(a, l, "--rekey", "missing", "--ref", "task-new"));
  diff(t, undefined, (a, l) => fu(a, l, "--rekey", "missing", "--ref", "task-new"));
  diff(t, BASE, (a, l) => fu(a, l, "--rekey", "task-active", "--ref", "task-active"));
  diff(t, BASE, (a, l) => fu(a, l, "--rekey", "task-active", "--ref", "bad ref"));
  diff(t, BASE, (a, l) => fu(a, l, "--rekey", "task-active"));
  diff(t, BASE, (a, l) => fu(a, l, "--rekey", "", "--ref", "task-new"));
  diff(t, BASE, (a, l) => fu(a, l, "--rekey", "", "--entry", "abc"));
  const conflict = `${BASE}  - kind: ui-review\n    ref: task-moved\n    needs: ui-ux-review\n`;
  diff(t, conflict, (a, l) => fu(a, l, "--rekey", "task-active", "--ref", "task-moved"));
});

await test("rekey defers cleanly when ledger.gates.json exists (followups-1b)", (t) => {
  const dir = sandbox(t);
  const [assets, ledger] = [join(dir, "assets.yaml"), join(dir, "ledger.jsonl")];
  writeFileSync(assets, BASE, { mode: 0o600 });
  writeFileSync(`${ledger}.gates.json`, "{}", { mode: 0o600 });
  const res = runFollowups(fu(assets, ledger, "--rekey", "task-active", "--ref", "org/repo#42"), {
    home: dir,
    env: { HOME: dir },
  });
  assert.equal(res.status, "defer", JSON.stringify(res));
  assert.equal(readOpt(assets), BASE);
});

await test("rekey on ambiguous ref prints choices then --entry rekeys chosen entry", (t) => {
  const { py } = diff(t, AMBIGUOUS, (a, l) => fu(a, l, "--rekey", "dup-ref", "--ref", "moved-ref"));
  const token = ENTRY_TOK_RE.exec(py.stdout)?.[1];
  assert.ok(token !== undefined && token !== "", py.stdout);
  diff(t, AMBIGUOUS, (a, l) =>
    fu(a, l, "--rekey", "dup-ref", "--ref", "moved-ref", "--entry", token),
  );
});

await test("rekey and done handle leading-dash refs passed with =", (t) => {
  diff(t, BASE.replace("task-active", "-dash-ref"), (a, l) =>
    fu(a, l, "--rekey=-dash-ref", "--ref", "clean-ref"),
  );
  diff(t, AMBIGUOUS.replaceAll("dup-ref", "-dup"), (a, l) => fu(a, l, "--done=-dup"));
});

await test("harnesses overlay applies preferences per active harness and preserves base otherwise", (t) => {
  const withHarness = `${BASE}harnesses:\n  claude-code:\n    preferences:\n      followups:\n        expire_after_days: 0\n  t3:\n    preferences:\n      daemon:\n        durability: on\n`;
  diff(t, withHarness, (a, l) => fu(a, l, "--expire"));
  diff(t, withHarness, (a, l) => fu(a, l, "--expire"), {
    env: { AGENT_ORCHESTRATION_HARNESS: "claude-code" },
  });
  diff(t, withHarness, (a, l) => fu(a, l, "--add", "--ref", "h-add"), {
    env: { T3CODE_THREAD_ID: "thread-1" },
  });
  diff(t, withHarness, (a, l) => fu(a, l, "--done", "task-active"), {
    env: { T3CODE_THREAD_ID: "thread-1" },
  });
});

await test("F1: rekey with non-empty list/map thread defers pre-lock with zero writes", (t) => {
  for (const field of ["thread: [a, b]", "thread: {a: b}"]) {
    const dir = sandbox(t);
    const [assets, ledger] = [join(dir, "assets.yaml"), join(dir, "ledger.jsonl")];
    const seed = BASE.replace(
      "    needs: ui-ux-review\n",
      `    needs: ui-ux-review\n    ${field}\n`,
    );
    writeFileSync(assets, seed, { mode: 0o600 });
    const res = runFollowups(fu(assets, ledger, "--rekey", "task-active", "--ref", "task-moved"), {
      home: dir,
      env: { HOME: dir },
    });
    assert.equal(res.status, "defer", `${field}: ${JSON.stringify(res)}`);
    assert.equal(readOpt(assets), seed, `${field}: assets mutated on defer`);
  }
});

await test("F2: add with invalid or ambiguous provider aliases defers pre-lock with zero writes", (t) => {
  const cases = [
    ["scalar-alias", "version: 1\nproviders:\n  - id: codex\n    aliases: foo\n"],
    [
      "dup-alias",
      "version: 1\nproviders:\n  - id: codex\n    aliases: [foo]\n  - id: claude\n    aliases: [foo]\n",
    ],
    [
      "alias-collides-id",
      "version: 1\nproviders:\n  - id: codex\n    aliases: [claude]\n  - id: claude\n",
    ],
    ["colon-alias", "version: 1\nproviders:\n  - id: codex\n    aliases: [a:b]\n"],
    ["colon-id", "version: 1\nproviders:\n  - id: a:b\n"],
  ] as const;
  for (const [label, seed] of cases) {
    const dir = sandbox(t);
    const [assets, ledger] = [join(dir, "assets.yaml"), join(dir, "ledger.jsonl")];
    writeFileSync(assets, seed, { mode: 0o600 });
    const res = runFollowups(
      fu(assets, ledger, "--add", "--ref", "r1", "--needs", "provider:codex/m"),
      {
        home: dir,
        env: { HOME: dir },
      },
    );
    assert.equal(res.status, "defer", `${label}: ${JSON.stringify(res)}`);
    assert.equal(readOpt(assets), seed, `${label}: assets mutated on defer`);
  }
});

await test("F3: expire with float expire_after_days in overlay or base defers pre-lock with zero writes", (t) => {
  const threeDay = [
    "version: 1",
    "updated: 2026-12-01T00:00:00+00:00",
    "providers:",
    "  - id: codex",
    "followups:",
    "  - kind: ui-review",
    "    ref: task-3d",
    "    needs: ui-ux-review",
    "    recorded_at: 2026-12-22T00:00:00+00:00",
    "",
  ].join("\n");
  const overlaySeed = `${threeDay}harnesses:\n  t3:\n    preferences:\n      followups:\n        expire_after_days: 2.0\n`;
  const baseSeed = `${threeDay}preferences:\n  followups:\n    expire_after_days: 2.0\n`;
  for (const [label, seed, env] of [
    ["overlay", overlaySeed, { T3CODE_THREAD_ID: "thread-1" }],
    ["base", baseSeed, {}],
  ] as const) {
    const dir = sandbox(t);
    const [assets, ledger] = [join(dir, "assets.yaml"), join(dir, "ledger.jsonl")];
    writeFileSync(assets, seed, { mode: 0o600 });
    const res = runFollowups(fu(assets, ledger, "--expire"), {
      home: dir,
      env: { HOME: dir, ...env },
    });
    assert.equal(res.status, "defer", `${label}: ${JSON.stringify(res)}`);
    assert.equal(readOpt(assets), seed, `${label}: assets mutated on defer`);
  }
});
