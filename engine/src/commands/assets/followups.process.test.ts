// Differential & regression tests for K4 native `followups` writer (#618).
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import {
  appendFileSync,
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
import type { FollowupsOptions } from "./followups.ts";
import { nodeAssetsFileOps } from "./transaction.ts";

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
  for (const op of [["--add", "--ref", "r"], ["--expire"], ["--stale"], ["--restore", "r"], []]) {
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

await test("followups --expire defers non-ISO and unmodeled timestamps before lock K (F3/N1)", (t) => {
  for (const [label, stamp] of [
    ["N1-slash-date", "2026/01/01"],
    ["N1-word-date", "January 1, 2026"],
    ["N1-bad-offset", "2026-12-25T10:00:00+99:00"],
    ["N1-leading-space", " 2027-01-01T10:00:00+00:00"],
  ] as const) {
    const content = [
      "version: 1",
      "updated: 2026-12-01T00:00:00+00:00",
      "providers:",
      "  - id: codex",
      "    status: ok",
      "followups:",
      "  - kind: ui-review",
      '    ref: "ts-case"',
      "    needs: ui-ux-review",
      `    recorded_at: ${JSON.stringify(stamp)}`,
      "",
    ].join("\n");
    assertDefersCleanly(t, label, content, (a) => [
      "followups",
      "--expire",
      "--assets",
      a,
      "--now",
      NOW,
    ]);
  }
});

await test("followups --add with empty --needs falls back to Python defaults (N3)", (t) => {
  assertMatchesPython(t, BASE_ASSETS, (a, l) => [
    "followups",
    "--add",
    "--kind",
    "ui-review",
    "--ref",
    "empty-need-ui",
    "--needs",
    "",
    "--assets",
    a,
    "--ledger",
    l,
    "--now",
    NOW,
  ]);
  assertMatchesPython(t, BASE_ASSETS, (a, l) => [
    "followups",
    "--add",
    "--kind",
    "resume",
    "--ref",
    "empty-need-resume",
    "--needs=",
    "--assets",
    a,
    "--ledger",
    l,
    "--now",
    NOW,
  ]);
});

await test("followups defers invalid calendar dates and offsets in --now before lock K (N4)", (t) => {
  for (const [label, now] of [
    ["N4-bad-month-day-time", "2026-13-45T99:99:99+00:00"],
    ["N4-feb-30", "2026-02-30T10:00:00+00:00"],
    ["N4-bad-offset", "2026-12-25T10:00:00+99:00"],
  ] as const) {
    assertDefersCleanly(t, label, BASE_ASSETS, (a) => [
      "followups",
      "--add",
      "--ref",
      "bad-now",
      "--assets",
      a,
      "--now",
      now,
    ]);
  }
});

await test("followups --done does not delete when lock K race makes ref ambiguous (N2)", async (t) => {
  const dir = makeSandbox(t);
  const assets = join(dir, "assets.yaml");
  writeFileSync(assets, BASE_ASSETS, { mode: 0o600 });
  const lockMod = new URL("./lock.ts", import.meta.url).href;
  const entryMod = new URL("./entry.ts", import.meta.url).href;
  const waitLine = (child: ChildProcess, marker: string) =>
    new Promise<void>((resolve, reject) => {
      let buf = "";
      child.stdout?.on("data", (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        if (buf.includes(marker)) resolve();
      });
      child.once("error", reject);
      child.once("exit", (code) => reject(new Error(`holder exited early: ${String(code)}`)));
    });
  const holder = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import { readFileSync, readSync, writeFileSync } from "node:fs";
import { withAssetsLock } from ${JSON.stringify(lockMod)};
const file = process.argv[1];
withAssetsLock(file, () => {
  process.stdout.write("HELD\\n");
  const b = Buffer.alloc(1);
  while (readSync(0, b, 0, 1, null) > 0) {}
  const dup = "  - kind: preferred-review\\n    ref: task-active\\n    needs: code-review\\n    recorded_at: 2026-12-24T01:00:00+00:00\\n";
  writeFileSync(file, readFileSync(file, "utf8") + dup, { mode: 0o600 });
});`,
      assets,
    ],
    { env: { PATH: process.env.PATH, HOME: dir, TMPDIR: dir }, stdio: ["pipe", "pipe", "pipe"] },
  );
  t.after(() => {
    holder.stdin.end();
    if (holder.exitCode === null && holder.signalCode === null) holder.kill("SIGKILL");
  });
  await waitLine(holder, "HELD\n");
  const contender = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import { runFollowups } from ${JSON.stringify(entryMod)};
const res = runFollowups(["followups", "--done", "task-active", "--assets", process.argv[1], "--now", ${JSON.stringify(NOW)}], { home: process.argv[2], env: { HOME: process.argv[2] } });
process.stdout.write(JSON.stringify(res));`,
      assets,
      dir,
    ],
    { env: { PATH: process.env.PATH, HOME: dir, TMPDIR: dir }, stdio: ["ignore", "pipe", "pipe"] },
  );
  let out = "";
  contender.stdout.on("data", (chunk: Buffer) => {
    out += chunk.toString("utf8");
  });
  holder.stdin.end();
  const code = await new Promise<number | null>((resolve) => contender.once("exit", resolve));
  assert.equal(code, 0);
  const parsed = JSON.parse(out) as { status: string; exitCode?: number; stdout?: string };
  assert.equal(
    parsed.status === "handled" &&
      parsed.exitCode === 1 &&
      (parsed.stdout ?? "").includes("choose one follow-up using a listed --entry command"),
    true,
    out,
  );
  assert.equal(readFileSync(assets, "utf8").split("ref: task-active").length - 1, 2);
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
    "F9-symlinked-archive",
    BASE_ASSETS,
    (a) => ["followups", "--expire", "--assets", a, "--now", NOW],
    (dir) => {
      const target = join(dir, "other.jsonl");
      writeFileSync(target, "", { mode: 0o600 });
      symlinkSync(target, join(dir, "followups-archive.jsonl"));
    },
  );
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
  ] as const) {
    assertDefersCleanly(t, label, content, args);
  }
});

await test("followups consumes dash-prefixed argparse values and matches Python writes", (t) => {
  for (const args of [
    ["--add", "--ref", "-"],
    ["--add", "--ref", "-5"],
    ["--add", "--ref", "- item"],
    ["--add", "--ref", "r", "--needs", "-x y"],
    ["--add", "--ref", "r", "--after", "-1"],
    ["--add", "--ref", "-.5h"],
    ["--add", "--ref", "-١"],
    ["--done", "-"],
  ]) {
    assertMatchesPython(t, BASE_ASSETS, (a, l) => [
      "followups",
      "--assets",
      a,
      "--ledger",
      l,
      "--now",
      NOW,
      ...args,
    ]);
  }
});

await test("followups argument errors and empty selectors match Python before any write", (t) => {
  const dir = makeSandbox(t);
  const assets = join(dir, "assets.yaml");
  const seed = BASE_ASSETS.slice(0, BASE_ASSETS.indexOf("followups:"));
  writeFileSync(assets, seed);
  const snapshot = () =>
    readdirSync(dir)
      .sort()
      .map((name) => {
        const path = join(dir, name);
        const { ino, mode, mtimeNs, ctimeNs } = statSync(path, { bigint: true });
        return { name, ino, mode, mtimeNs, ctimeNs, contents: readFileSync(path) };
      });
  const before = snapshot();
  const cases = [
    [0, ["--done", ""]],
    [0, ["--done="]],
    [0, ["--restore", ""]],
    [0, ["--restore="]],
    [0, ["--done", "r", "--done="]],
    [1, ["--assets", ""]],
    [1, ["--assets="]],
    [1, ["--catalog", ""]],
    [1, ["--ledger", " \u0085"]],
    [2, ["--add", "--kind", "bogus"]],
    [2, ["--add", "--ref", "r", "--kind=resum"]],
    [2, ["--kind", "resum", "--add", "--expire"]],
    [2, ["--add", "--ref", "--stale-thing"]],
    [2, ["--ref", "--ref= has a space"]],
    [2, ["--ref", "--re= has a space"]],
    [2, ["--ref", "-h has a space"]],
    [2, ["--ref", "-x\ty"]],
    [2, ["--ref"]],
    [2, ["--done"]],
    [2, ["--add=yes"]],
    [2, ["--due="]],
    [2, ["--full=1"]],
    [2, ["--add", "--expire", "--kind", "bogus"]],
    [2, ["--restore=", "--add"]],
    [2, ["--expire", "--done", ""]],
  ] as const;
  for (const [exitCode, args] of cases) {
    const argv = ["followups", "--assets", assets, "--now", NOW, ...args];
    const label = JSON.stringify(args);
    const python = runPython(dir, argv);
    assert.equal(python.status, exitCode, label);
    assert.deepEqual(snapshot(), before, `Python wrote files for ${label}`);
    const result = runFollowups(argv, { home: dir, env: { HOME: dir } });
    assert.deepEqual(
      result,
      {
        status: "handled",
        exitCode,
        stdout: python.stdout,
        stderr: python.stderr,
      },
      label,
    );
    assert.deepEqual(snapshot(), before, `native followups wrote files for ${label}`);
  }
});

const expireArgs = (a: string, l: string) => [
  "followups",
  "--expire",
  "--assets",
  a,
  "--ledger",
  l,
  "--now",
  NOW,
];
const staleRow =
  '{"archived_at": "2026-12-02T00:00:00+00:00", "followup": {"recorded_at": "2026-12-01T00:00:00+00:00", "on_recovery": true, "needs": "any", "ref": "task-old", "kind": "resume"}}';
const run = (dir: string, options?: Omit<FollowupsOptions, "home" | "env">) =>
  runFollowups(expireArgs(join(dir, "assets.yaml"), join(dir, "ledger.jsonl")), {
    ...options,
    home: dir,
    env: { HOME: dir },
  });

await test("followups --expire takes only the assets lock (no nested archive lock)", (t) => {
  const dir = makeSandbox(t);
  writeFileSync(join(dir, "assets.yaml"), BASE_ASSETS, { mode: 0o600 });
  const res = run(dir);
  assert.equal(res.status, "handled");
  assert.deepEqual(
    readdirSync(dir).filter((n) => n.startsWith("followups-archive.jsonl.lock")),
    [],
  );
});

await test("followups --expire survives an outer transaction retry with both files consistent", (t) => {
  const dir = makeSandbox(t);
  const assets = join(dir, "assets.yaml");
  writeFileSync(assets, BASE_ASSETS, { mode: 0o600 });
  const attempts: number[] = [];
  const res = run(dir, {
    hooks: {
      afterStage: ({ attempt }) => {
        attempts.push(attempt);
        if (attempt === 1) appendFileSync(assets, "# external edit\n");
      },
    },
  });
  assert.deepEqual(attempts, [1, 2]);
  assert.equal(res.status, "handled", JSON.stringify(res));
  assert.equal(res.exitCode, 0, JSON.stringify(res));
  const after = readFileSync(assets, "utf8");
  assert.ok(after.includes("# external edit"), after);
  assert.ok(!after.includes("ref: task-old"), after);
  const archive = readFileSync(join(dir, "followups-archive.jsonl"), "utf8");
  assert.equal(archive.split("\n").filter(Boolean).length, 1, archive);
});

await test("followups --expire appends to an existing archive like Python", (t) => {
  for (const archiveSeed of [
    "",
    '{"archived_at": "2026-12-02T00:00:00+00:00", "followup": {"kind": "ui-review", "ref": "older"}}\n',
    `${staleRow}\n`,
    [
      '{"note": "kept é \\u2028", "archived_at": "x", "followup": {"10": 1, "n": 1.0, "big": 12345678901234567890, "e": 1e300, "f": NaN, "a": [1, -0.0, null, true]}}',
      "",
      "   ",
      `${staleRow}\r`,
      '{"followup":{"ref":"dup","ref":"last"},"followup":{"x":""}}',
    ].join("\n"),
  ])
    assertMatchesPython(t, BASE_ASSETS, expireArgs, { archiveSeed, checkMode: true });
});

await test("followups --expire defers on a corrupt archive before lock K", (t) => {
  for (const [label, seed] of [
    ["invalid-json", "{nope\n"],
    ["non-dict-row", "[1]\n"],
    ["non-dict-followup", '{"followup": 1}\n'],
    ["missing-followup", '{"archived_at": "x"}\n'],
    ["bom", `\ufeff${staleRow}\n`],
    ["invalid-utf8", Buffer.from([0x7b, 0xff, 0x7d, 0x0a])],
    ["lone-surrogate", '{"followup": {"ref": "\\ud800"}}\n'],
  ] as const) {
    assertDefersCleanly(
      t,
      label,
      BASE_ASSETS,
      (a, dir) => expireArgs(a, join(dir, "ledger.jsonl")),
      (dir) => writeFileSync(join(dir, "followups-archive.jsonl"), seed, { mode: 0o600 }),
    );
  }
});

await test("followups writes respect preferences.daemon.durability", (t) => {
  for (const [pref, expected] of [
    ["on", true],
    ["off", false],
  ] as const) {
    const dir = makeSandbox(t);
    const assets = join(dir, "assets.yaml");
    writeFileSync(assets, `${BASE_ASSETS}preferences:\n  daemon:\n    durability: ${pref}\n`, {
      mode: 0o600,
    });
    const real = nodeAssetsFileOps();
    const seen: boolean[] = [];
    const res = run(dir, {
      ops: {
        writeStaged: (d, bytes, durability) => {
          seen.push(durability);
          return real.writeStaged(d, bytes, durability);
        },
      },
    });
    assert.equal(res.status, "handled", JSON.stringify(res));
    assert.deepEqual(seen, [expected, expected], pref);
  }
});

await test("followups defers an unmodeled durability preference before lock K", (t) => {
  for (const pref of ["maybe", "true", "1"]) {
    const content = `${BASE_ASSETS}preferences:\n  daemon:\n    durability: ${pref}\n`;
    assertDefersCleanly(t, `durability-${pref}`, content, (a, dir) =>
      expireArgs(a, join(dir, "ledger.jsonl")),
    );
  }
});
