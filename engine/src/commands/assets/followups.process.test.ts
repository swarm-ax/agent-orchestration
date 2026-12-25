// Differential tests for K4 native `followups` writer & archive writer (#618).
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

function runPython(
  home: string,
  args: string[],
): { status: number; stdout: string; stderr: string } {
  const proc = spawnSync("python3", [ORCH_PY, ...args], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      HOME: home,
      TMPDIR: home,
      AGENT_ORCHESTRATION_ENGINE: "python",
      NO_COLOR: "1",
    },
  });
  return {
    status: proc.status ?? -1,
    stdout: proc.stdout,
    stderr: proc.stderr,
  };
}

function readOptional(path: string): string | undefined {
  return existsSync(path) ? readFileSync(path, "utf8") : undefined;
}

function assertMatchesPython(
  t: TestContext,
  seed: string | undefined,
  buildArgs: (assetsPath: string, ledgerPath: string) => string[],
  options?: { archiveSeed?: string; checkMode?: boolean },
): void {
  const pyHome = makeSandbox(t);
  const enHome = makeSandbox(t);
  const pyAssets = join(pyHome, "assets.yaml");
  const enAssets = join(enHome, "assets.yaml");
  const pyLedger = join(pyHome, "ledger.jsonl");
  const enLedger = join(enHome, "ledger.jsonl");
  if (seed !== undefined) {
    writeFileSync(pyAssets, seed, { mode: 0o600 });
    writeFileSync(enAssets, seed, { mode: 0o600 });
  }
  if (options?.archiveSeed !== undefined) {
    writeFileSync(join(pyHome, "followups-archive.jsonl"), options.archiveSeed, { mode: 0o600 });
    writeFileSync(join(enHome, "followups-archive.jsonl"), options.archiveSeed, { mode: 0o600 });
  }

  const pyArgs = buildArgs(pyAssets, pyLedger);
  const enArgs = buildArgs(enAssets, enLedger);
  const py = runPython(pyHome, pyArgs);
  const en = runFollowups(enArgs, { home: enHome, env: { HOME: enHome } });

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
  if (options?.checkMode === true && existsSync(enAssets)) {
    assert.equal(statSync(enAssets).mode & 0o777, 0o600, "assets.yaml mode must be 0600");
  }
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
    (assets, ledger) => [
      "followups",
      "--add",
      "--kind",
      "ui-review",
      "--ref",
      "pr-42",
      "--needs",
      "provider:cx/default",
      "--assets",
      assets,
      "--ledger",
      ledger,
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
    (assets, ledger) => [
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
      assets,
      "--ledger",
      ledger,
      "--now",
      NOW,
    ],
    { checkMode: true },
  );
});

await test("followups --add validation errors match Python byte-for-byte", (t) => {
  assertMatchesPython(t, BASE_ASSETS, (assets, ledger) => [
    "followups",
    "--add",
    "--kind",
    "ui-review",
    "--assets",
    assets,
    "--ledger",
    ledger,
    "--now",
    NOW,
  ]);
  assertMatchesPython(t, BASE_ASSETS, (assets, ledger) => [
    "followups",
    "--entry",
    "deadbeef",
    "--assets",
    assets,
    "--ledger",
    ledger,
    "--now",
    NOW,
  ]);
});

await test("followups --add updates existing matching entry in place", (t) => {
  assertMatchesPython(t, BASE_ASSETS, (assets, ledger) => [
    "followups",
    "--add",
    "--kind",
    "resume",
    "--ref",
    "task-old",
    "--needs",
    "provider:codex/fast",
    "--assets",
    assets,
    "--ledger",
    ledger,
    "--now",
    NOW,
  ]);
});

await test("followups --add resume already scheduled matches Python", (t) => {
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
    "",
  ].join("\n");
  assertMatchesPython(t, scheduled, (assets, ledger) => [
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
    assets,
    "--ledger",
    ledger,
    "--now",
    NOW,
  ]);
});

await test("followups --done clears matching entry and preserves comments", (t) => {
  assertMatchesPython(t, BASE_ASSETS, (assets, ledger) => [
    "followups",
    "--done",
    "task-active",
    "--assets",
    assets,
    "--ledger",
    ledger,
    "--now",
    NOW,
  ]);
});

await test("followups --done on missing ref is a no-op matching Python", (t) => {
  assertMatchesPython(t, BASE_ASSETS, (assets, ledger) => [
    "followups",
    "--done",
    "no-such-ref",
    "--assets",
    assets,
    "--ledger",
    ledger,
    "--now",
    NOW,
  ]);
});

await test("followups --stale lists stale entries and stamps unseen seen_at", (t) => {
  assertMatchesPython(t, BASE_ASSETS, (assets, ledger) => [
    "followups",
    "--stale",
    "--assets",
    assets,
    "--ledger",
    ledger,
    "--now",
    NOW,
  ]);
});

await test("followups --expire archives stale entries atomically and matches Python byte-for-byte", (t) => {
  assertMatchesPython(
    t,
    BASE_ASSETS,
    (assets, ledger) => [
      "followups",
      "--expire",
      "--assets",
      assets,
      "--ledger",
      ledger,
      "--now",
      NOW,
    ],
    { checkMode: true },
  );
});

await test("followups --expire deduplicates against existing archive rows", (t) => {
  const existingArchive = `${JSON.stringify({
    archived_at: "2026-12-20T00:00:00+00:00",
    followup: {
      kind: "resume",
      ref: "task-old",
      needs: "any",
      on_recovery: true,
      recorded_at: "2026-12-01T00:00:00+00:00",
    },
  })}\n`;
  assertMatchesPython(
    t,
    BASE_ASSETS,
    (assets, ledger) => [
      "followups",
      "--expire",
      "--assets",
      assets,
      "--ledger",
      ledger,
      "--now",
      NOW,
    ],
    { archiveSeed: existingArchive, checkMode: true },
  );
});

await test("followups --restore recovers archived entry and matches Python byte-for-byte", (t) => {
  const archive = `${JSON.stringify({
    archived_at: "2026-12-20T00:00:00+00:00",
    followup: {
      kind: "ui-review",
      ref: "task-archived",
      needs: "ui-ux-review",
      recorded_at: "2026-12-01T00:00:00+00:00",
      seen_at: "2026-12-02T00:00:00+00:00",
    },
  })}\n`;
  assertMatchesPython(
    t,
    BASE_ASSETS,
    (assets, ledger) => [
      "followups",
      "--restore",
      "task-archived",
      "--assets",
      assets,
      "--ledger",
      ledger,
      "--now",
      NOW,
    ],
    { archiveSeed: archive, checkMode: true },
  );
});

await test("followups --rekey defers before lock K leaving argv unmutated", (t) => {
  const dir = makeSandbox(t);
  const assets = join(dir, "assets.yaml");
  writeFileSync(assets, BASE_ASSETS, { mode: 0o600 });
  const argv = [
    "followups",
    "--rekey",
    "task-active",
    "--ref",
    "task-moved",
    "--assets",
    assets,
    "--now",
    NOW,
  ];
  const snapshot = [...argv];
  const res = runFollowups(argv, { home: dir, env: { HOME: dir } });
  assert.equal(res.status, "defer");
  assert.deepEqual(argv, snapshot);
  assert.deepEqual(
    readdirSync(dir).filter((n) => n.endsWith(".lock.sqlite")),
    [],
  );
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

await test("defer-before-lock: every defer leaves argv unmutated, writes nothing, creates no lockfile", (t) => {
  const cases: {
    name: string;
    content?: string;
    args: (p: string) => string[];
    archive?: string;
  }[] = [
    {
      name: "idempotency-key",
      content: BASE_ASSETS,
      args: (p) => ["followups", "--add", "--ref", "r", "--idempotency-key", "k1", "--assets", p],
    },
    {
      name: "unknown-flag",
      content: BASE_ASSETS,
      args: (p) => ["followups", "--add", "--ref", "r", "--bogus-flag", "--assets", p],
    },
    {
      name: "BOM-in-assets",
      content: `\ufeff${BASE_ASSETS}`,
      args: (p) => ["followups", "--add", "--ref", "r", "--assets", p],
    },
    {
      name: "CR-line-ending",
      content: BASE_ASSETS.replaceAll("\n", "\r\n"),
      args: (p) => ["followups", "--expire", "--assets", p],
    },
    {
      name: "yaml-anchor",
      content: "version: 1\nproviders:\n  - id: codex\n    a: &x 1\n",
      args: (p) => ["followups", "--add", "--ref", "r", "--assets", p],
    },
    {
      name: "harness-override",
      content: "version: 1\nproviders:\n  - id: codex\nharnesses:\n  codex:\n    aliases: {}\n",
      args: (p) => ["followups", "--add", "--ref", "r", "--assets", p],
    },
    {
      name: "listing-mode",
      content: BASE_ASSETS,
      args: (p) => ["followups", "--due", "--assets", p],
    },
  ];

  for (const tc of cases) {
    const dir = makeSandbox(t);
    const assets = join(dir, "assets.yaml");
    if (tc.content !== undefined) writeFileSync(assets, tc.content, { mode: 0o600 });
    if (tc.archive !== undefined)
      writeFileSync(join(dir, "followups-archive.jsonl"), tc.archive, { mode: 0o600 });
    const argv = tc.args(assets);
    const snapshot = [...argv];
    const res = runFollowups(argv, { home: dir, env: { HOME: dir } });
    assert.equal(res.status, "defer", `${tc.name}: expected defer, got ${JSON.stringify(res)}`);
    assert.deepEqual(argv, snapshot, `${tc.name}: argv mutated`);
    assert.equal(readOptional(assets), tc.content, `${tc.name}: assets modified`);
    const lockFiles = readdirSync(dirname(assets)).filter((n) => n.endsWith(".lock.sqlite"));
    assert.deepEqual(
      lockFiles,
      [],
      `${tc.name}: lockfile created on defer: ${lockFiles.join(",")}`,
    );
  }
});
