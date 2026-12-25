// Differential & regression tests for K4 native `followups` writer (#618).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { followupArchivePath, runFollowups } from "./entry.ts";

const REPO_ROOT = new URL("../../../../", import.meta.url).pathname;
const ORCH_PY = join(REPO_ROOT, "skills/agent-orchestration/scripts/orch.py");
const NOW = "2026-12-25T10:20:30+00:00";

const BASE_ASSETS = [
  "version: 1",
  "updated: 2026-12-01T00:00:00+00:00",
  "providers:",
  "  - id: codex",
  "    aliases:",
  "      - cx",
  "    status: ok",
  "    # provider note",
  "followups:",
  "  # keep this standalone note",
  "  - kind: ui-review # kind note",
  "    ref: task-active",
  "    needs: ui-ux-review",
  "    recorded_at: 2026-12-24T00:00:00+00:00",
  "  - kind: resume",
  "    ref: task-old",
  "    needs: any",
  "    on_recovery: true",
  "    recorded_at: 2026-12-01T00:00:00+00:00 # old note",
  "  - kind: ui-review",
  "    ref: task-unseen",
  "    needs: ui-ux-review",
  "",
].join("\n");

function makeSandbox(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "k4-followups-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function runPython(home: string, args: string[], extraEnv?: NodeJS.ProcessEnv) {
  const proc = spawnSync("python3", [ORCH_PY, ...args], {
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
  return { status: proc.status ?? -1, stdout: proc.stdout, stderr: proc.stderr };
}
const readOptional = (p: string) => (existsSync(p) ? readFileSync(p, "utf8") : undefined);

function assertMatchesPython(
  t: TestContext,
  seed: string | undefined,
  buildArgs: (assetsPath: string, ledgerPath: string) => string[],
  options?: { archiveSeed?: string; checkMode?: boolean },
): void {
  const pyHome = makeSandbox(t);
  const enHome = makeSandbox(t);
  const [pyAssets, enAssets] = [join(pyHome, "assets.yaml"), join(enHome, "assets.yaml")];
  const [pyLedger, enLedger] = [join(pyHome, "ledger.jsonl"), join(enHome, "ledger.jsonl")];
  if (seed !== undefined) {
    writeFileSync(pyAssets, seed, { mode: 0o600 });
    writeFileSync(enAssets, seed, { mode: 0o600 });
  }
  if (options?.archiveSeed !== undefined) {
    writeFileSync(join(pyHome, "followups-archive.jsonl"), options.archiveSeed, { mode: 0o600 });
    writeFileSync(join(enHome, "followups-archive.jsonl"), options.archiveSeed, { mode: 0o600 });
  }
  const py = runPython(pyHome, buildArgs(pyAssets, pyLedger));
  const en = runFollowups(buildArgs(enAssets, enLedger), { home: enHome, env: { HOME: enHome } });
  assert.equal(en.status, "handled", `expected handled, got ${JSON.stringify(en)}`);
  assert.equal(en.exitCode, py.status, `exitCode mismatch\npy: ${py.stdout}\nen: ${en.stdout}`);
  assert.equal(en.stderr, py.stderr, "stderr mismatch");
  assert.equal(
    en.stdout.replaceAll(enHome, "<HOME>"),
    py.stdout.replaceAll(pyHome, "<HOME>"),
    "stdout mismatch",
  );
  assert.equal(readOptional(enAssets), readOptional(pyAssets), "assets.yaml bytes mismatch");
  assert.equal(
    readOptional(join(enHome, "followups-archive.jsonl")),
    readOptional(join(pyHome, "followups-archive.jsonl")),
    "followups-archive.jsonl bytes mismatch",
  );
  if (options?.checkMode === true && existsSync(enAssets))
    assert.equal(statSync(enAssets).mode & 0o777, 0o600, "assets.yaml mode must be 0600");
}

function assertDefersCleanly(
  t: TestContext,
  label: string,
  content: string | undefined,
  buildArgs: (assetsPath: string, dir: string) => string[],
  setup?: (dir: string) => void,
): void {
  const dir = makeSandbox(t);
  const assets = join(dir, "assets.yaml");
  if (content !== undefined) writeFileSync(assets, content, { mode: 0o600 });
  setup?.(dir);
  const archive = join(dir, "followups-archive.jsonl");
  const archiveBefore = readOptional(archive);
  const argv = buildArgs(assets, dir);
  const snapshot = [...argv];
  const res = runFollowups(argv, { home: dir, env: { HOME: dir } });
  assert.equal(res.status, "defer", `${label}: expected defer, got ${JSON.stringify(res)}`);
  assert.deepEqual(argv, snapshot, `${label}: argv mutated`);
  assert.equal(readOptional(assets), content, `${label}: assets modified`);
  assert.equal(readOptional(archive), archiveBefore, `${label}: archive modified`);
  assert.deepEqual(
    readdirSync(dirname(assets)).filter((n) => n.endsWith(".lock.sqlite")),
    [],
    `${label}: lockfile created on defer`,
  );
}

await test("followupArchivePath mirrors Python _followup_archive", () => {
  assert.equal(followupArchivePath("/tmp/dir/assets.yaml"), "/tmp/dir/followups-archive.jsonl");
  assert.equal(
    followupArchivePath("/tmp/dir/custom.yaml"),
    "/tmp/dir/custom.yaml.followups-archive.jsonl",
  );
});

await test("followups --add ui-review matches Python byte-for-byte", (t) => {
  assertMatchesPython(
    t,
    BASE_ASSETS,
    (a, l) => [
      "followups",
      "--add",
      "--kind",
      "ui-review",
      "--ref",
      "pr-42",
      "--needs",
      "provider:cx/default",
      "--assets",
      a,
      "--ledger",
      l,
      "--now",
      NOW,
    ],
    { checkMode: true },
  );
});

await test("followups --add resume creates missing assets.yaml with mode 0600", (t) => {
  assertMatchesPython(
    t,
    undefined,
    (a, l) => [
      "followups",
      "--add",
      "--kind",
      "resume",
      "--ref",
      "task-new",
      "--needs",
      "any",
      "--after",
      "2026-12-26T00:00:00+00:00",
      "--on-recovery",
      "--assets",
      a,
      "--ledger",
      l,
      "--now",
      NOW,
    ],
    { checkMode: true },
  );
});

await test("followups --add validation and --entry errors match Python (F1)", (t) => {
  assertMatchesPython(t, BASE_ASSETS, (a, l) => [
    "followups",
    "--add",
    "--kind",
    "ui-review",
    "--assets",
    a,
    "--ledger",
    l,
    "--now",
    NOW,
  ]);
  for (const op of [["--add", "--ref", "r"], ["--expire"], []]) {
    assertMatchesPython(t, BASE_ASSETS, (a, l) => [
      "followups",
      ...op,
      "--entry",
      "deadbeef",
      "--assets",
      a,
      "--ledger",
      l,
      "--now",
      NOW,
    ]);
  }
  for (const op of [["--stale"], ["--restore", "r"]]) {
    assertDefersCleanly(t, `F1-defer-${op[0]}`, BASE_ASSETS, (a) => [
      "followups",
      ...op,
      "--entry",
      "deadbeef",
      "--assets",
      a,
      "--now",
      NOW,
    ]);
  }
});

await test("followups --add updates existing matching entry in place", (t) => {
  assertMatchesPython(t, BASE_ASSETS, (a, l) => [
    "followups",
    "--add",
    "--kind",
    "resume",
    "--ref",
    "task-old",
    "--needs",
    "provider:codex/fast",
    "--assets",
    a,
    "--ledger",
    l,
    "--now",
    NOW,
  ]);
});

await test("followups --add non-resume with --after formats parens like Python (F6)", (t) => {
  assertMatchesPython(t, BASE_ASSETS, (a, l) => [
    "followups",
    "--add",
    "--kind",
    "ui-review",
    "--ref",
    "task-after",
    "--needs",
    "ui-ux-review",
    "--after",
    "2026-12-26T00:00:00+00:00",
    "--assets",
    a,
    "--ledger",
    l,
    "--now",
    NOW,
  ]);
});

await test("followups --add resume already scheduled performs zero writes beside undated entry (F7)", (t) => {
  const scheduled = [
    "version: 1",
    "updated: 2026-12-25T00:00:00+00:00",
    "providers:",
    "  - id: codex",
    "    status: ok",
    "followups:",
    "  - kind: resume",
    "    ref: task-1",
    "    needs: any",
    "    on_recovery: true",
    "    recorded_at: 2026-12-25T00:00:00+00:00",
    "  - kind: ui-review",
    "    ref: task-undated",
    "    needs: ui-ux-review",
    "",
  ].join("\n");
  assertMatchesPython(t, scheduled, (a, l) => [
    "followups",
    "--add",
    "--kind",
    "resume",
    "--ref",
    "task-1",
    "--needs",
    "any",
    "--on-recovery",
    "--assets",
    a,
    "--ledger",
    l,
    "--now",
    NOW,
  ]);
});

await test("followups --done clears matching entry and preserves comments", (t) => {
  assertMatchesPython(t, BASE_ASSETS, (a, l) => [
    "followups",
    "--done",
    "task-active",
    "--assets",
    a,
    "--ledger",
    l,
    "--now",
    NOW,
  ]);
});

await test("followups --done on missing ref is a no-op matching Python", (t) => {
  assertMatchesPython(t, BASE_ASSETS, (a, l) => [
    "followups",
    "--done",
    "no-such-ref",
    "--assets",
    a,
    "--ledger",
    l,
    "--now",
    NOW,
  ]);
});

await test("followups --expire archives stale entries atomically and matches Python byte-for-byte", (t) => {
  assertMatchesPython(
    t,
    BASE_ASSETS,
    (a, l) => ["followups", "--expire", "--assets", a, "--ledger", l, "--now", NOW],
    { checkMode: true },
  );
});

await test("followups --expire treats non-ISO dates as undated like Python (F3)", (t) => {
  const nonIso = [
    "version: 1",
    "updated: 2026-12-01T00:00:00+00:00",
    "providers:",
    "  - id: codex",
    "    status: ok",
    "followups:",
    "  - kind: ui-review",
    '    ref: "slash-date"',
    "    needs: ui-ux-review",
    '    recorded_at: "2026/01/01"',
    "  - kind: ui-review",
    '    ref: "word-date"',
    "    needs: ui-ux-review",
    '    recorded_at: "January 1, 2026"',
    "",
  ].join("\n");
  assertMatchesPython(t, nonIso, (a, l) => [
    "followups",
    "--expire",
    "--assets",
    a,
    "--ledger",
    l,
    "--now",
    NOW,
  ]);
});

await test("followups without --now uses local TZ offset matching Python under TZ=America/Bogota (F5)", (t) => {
  const dir = makeSandbox(t);
  const assets = join(dir, "assets.yaml");
  const child = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import { runFollowups } from ${JSON.stringify(new URL("./entry.ts", import.meta.url).href)};
const res = runFollowups(["followups", "--add", "--ref", "tz-test", "--assets", process.argv[1]], { home: process.argv[2], env: { HOME: process.argv[2] } });
process.stdout.write(JSON.stringify(res));`,
      assets,
      dir,
    ],
    {
      encoding: "utf8",
      env: { PATH: process.env.PATH, HOME: dir, TMPDIR: dir, TZ: "America/Bogota" },
    },
  );
  const written = readFileSync(assets, "utf8");
  assert.equal(child.status, 0, child.stderr);
  assert.ok(written.includes("recorded_at: ") && written.includes("-05:00"), written);
});

await test("followups --expire follows symlinked assets.yaml and writes archive beside realpath", (t) => {
  const dir = makeSandbox(t);
  const realDir = join(dir, "dotfiles");
  const linkDir = join(dir, "cfg");
  spawnSync("mkdir", ["-p", realDir, linkDir]);
  const realAssets = join(realDir, "assets.yaml");
  const linkAssets = join(linkDir, "assets.yaml");
  writeFileSync(realAssets, BASE_ASSETS, { mode: 0o600 });
  symlinkSync(realAssets, linkAssets);
  const res = runFollowups(["followups", "--expire", "--assets", linkAssets, "--now", NOW], {
    home: dir,
    env: { HOME: dir },
  });
  assert.equal(res.status, "handled");
  assert.equal(res.exitCode, 0);
  assert.equal(existsSync(join(realDir, "followups-archive.jsonl")), true);
  assert.equal(existsSync(join(linkDir, "followups-archive.jsonl")), false);
});

await test("defer-before-lock covers F2, F4, F5, F8, F9, F10 and unported ops", (t) => {
  const nestedMeta = [
    "version: 1",
    "updated: 2026-12-01T00:00:00+00:00",
    "providers:",
    "  - id: codex",
    "    status: ok",
    "followups:",
    "  - kind: ui-review",
    "    ref: task-old",
    "    needs: ui-ux-review",
    "    recorded_at: 2026-12-01T00:00:00+00:00",
    "  - kind: ui-review",
    "    ref: task-active-nested",
    "    needs: ui-ux-review",
    "    recorded_at: 2026-12-24T00:00:00+00:00",
    "    meta: {a: {b: 1}}",
    "",
  ].join("\n");
  const bigIntAssets = [
    "version: 1",
    "updated: 2026-12-01T00:00:00+00:00",
    "providers:",
    "  - id: codex",
    "    status: ok",
    "followups:",
    "  - kind: ui-review",
    "    ref: task-old",
    "    needs: ui-ux-review",
    "    recorded_at: 2026-12-01T00:00:00+00:00",
    "    count: 12345678901234567890",
    "",
  ].join("\n");
  const commentNonMap = [
    "version: 1",
    "updated: 2026-12-01T00:00:00+00:00",
    "providers:",
    "  - id: codex",
    "    status: ok",
    "followups:",
    "  - bad # note",
    "",
  ].join("\n");
  const harnessPrefs = [
    "version: 1",
    "providers:",
    "  - id: codex",
    "harnesses:",
    "  claude-code:",
    "    preferences:",
    "      followups:",
    "        expire_after_days: 0",
    "",
  ].join("\n");

  assertDefersCleanly(t, "F2-harness-prefs", harnessPrefs, (a) => [
    "followups",
    "--expire",
    "--assets",
    a,
    "--now",
    NOW,
  ]);
  assertDefersCleanly(t, "F4-nested-meta-expire", nestedMeta, (a) => [
    "followups",
    "--expire",
    "--assets",
    a,
    "--now",
    NOW,
  ]);
  assertDefersCleanly(t, "F4-bigint-expire", bigIntAssets, (a) => [
    "followups",
    "--expire",
    "--assets",
    a,
    "--now",
    NOW,
  ]);
  assertDefersCleanly(t, "F4-comment-nonmap-add", commentNonMap, (a) => [
    "followups",
    "--add",
    "--ref",
    "r",
    "--assets",
    a,
    "--now",
    NOW,
  ]);
  assertDefersCleanly(t, "F5-naive-now", BASE_ASSETS, (a) => [
    "followups",
    "--add",
    "--ref",
    "r",
    "--assets",
    a,
    "--now",
    "2026-12-25T10:20:30",
  ]);
  assertDefersCleanly(t, "F5-date-only-now", BASE_ASSETS, (a) => [
    "followups",
    "--add",
    "--ref",
    "r",
    "--assets",
    a,
    "--now",
    "2026-12-25",
  ]);
  assertDefersCleanly(
    t,
    "F8-existing-archive-noncanon",
    BASE_ASSETS,
    (a) => ["followups", "--expire", "--assets", a, "--now", NOW],
    (dir) =>
      writeFileSync(
        join(dir, "followups-archive.jsonl"),
        '{"archived_at":"2026-12-20T00:00:00+00:00","note":"keep","followup":{"10":1,"n":1.0}}\n',
        { mode: 0o600 },
      ),
  );
  assertDefersCleanly(
    t,
    "F9-symlinked-ledger-gates",
    BASE_ASSETS,
    (a, dir) => [
      "followups",
      "--done",
      "task-active",
      "--assets",
      a,
      "--ledger",
      join(dir, "link.jsonl"),
      "--now",
      NOW,
    ],
    (dir) => {
      const realLedger = join(dir, "real.jsonl");
      writeFileSync(realLedger, "", { mode: 0o600 });
      writeFileSync(`${realLedger}.gates.json`, "{}", { mode: 0o600 });
      symlinkSync(realLedger, join(dir, "link.jsonl"));
    },
  );
  assertDefersCleanly(
    t,
    "F9-symlinked-archive",
    BASE_ASSETS,
    (a) => ["followups", "--expire", "--assets", a, "--now", NOW],
    (dir) => {
      const target = join(dir, "other.jsonl");
      writeFileSync(target, "", { mode: 0o600 });
      symlinkSync(target, join(dir, "followups-archive.jsonl"));
    },
  );
  assertDefersCleanly(t, "F10-empty-done", BASE_ASSETS, (a) => [
    "followups",
    "--done",
    "",
    "--assets",
    a,
    "--now",
    NOW,
  ]);
  assertDefersCleanly(t, "F10-invalid-kind", BASE_ASSETS, (a) => [
    "followups",
    "--add",
    "--kind",
    "bogus",
    "--ref",
    "r",
    "--assets",
    a,
    "--now",
    NOW,
  ]);
  assertDefersCleanly(t, "F10-dash-prefixed-value", BASE_ASSETS, (a) => [
    "followups",
    "--add",
    "--ref",
    "--stale-thing",
    "--assets",
    a,
    "--now",
    NOW,
  ]);
  for (const [label, content, args] of [
    [
      "idempotency-key",
      BASE_ASSETS,
      (a: string) => ["followups", "--add", "--ref", "r", "--idempotency-key", "k1", "--assets", a],
    ],
    [
      "unknown-flag",
      BASE_ASSETS,
      (a: string) => ["followups", "--add", "--ref", "r", "--bogus-flag", "--assets", a],
    ],
    [
      "BOM-in-assets",
      `\ufeff${BASE_ASSETS}`,
      (a: string) => ["followups", "--add", "--ref", "r", "--assets", a],
    ],
    [
      "CR-line-ending",
      BASE_ASSETS.replaceAll("\n", "\r\n"),
      (a: string) => ["followups", "--expire", "--assets", a],
    ],
    [
      "yaml-anchor",
      "version: 1\nproviders:\n  - id: codex\n    a: &x 1\n",
      (a: string) => ["followups", "--add", "--ref", "r", "--assets", a],
    ],
    ["listing-mode", BASE_ASSETS, (a: string) => ["followups", "--due", "--assets", a]],
    [
      "rekey",
      BASE_ASSETS,
      (a: string) => ["followups", "--rekey", "task-active", "--ref", "task-moved", "--assets", a],
    ],
    ["stale", BASE_ASSETS, (a: string) => ["followups", "--stale", "--assets", a]],
    ["restore", BASE_ASSETS, (a: string) => ["followups", "--restore", "task-old", "--assets", a]],
  ] as const) {
    assertDefersCleanly(t, label, content, args);
  }
});
