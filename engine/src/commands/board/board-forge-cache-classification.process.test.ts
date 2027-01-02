import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  ALPHA,
  flowReply,
  forge,
  NOW,
  openStates,
  PREFERENCE,
} from "../../../tooling/parity/board-reconcile-fixture.ts";
import { guardDefer, tree } from "../../slice-router/host-shape/tree.ts";
import { runPlansItem } from "../plans/entry.ts";
import { runBoard } from "./entry.ts";

const ORCH = new URL("../../../../skills/agent-orchestration/scripts/orch.py", import.meta.url)
  .pathname;
const PLAIN = "version: 1\n";
const MTIME = new Date("2026-03-20T11:00:00Z");
const GH = forge(openStates("2026-03-01T00:00:00Z"), flowReply("2026-03-01T00:00:00Z"));
const ITEM_PLAN = [
  "# Sync fixture",
  "",
  "Repo: acme/widgets",
  "",
  "## Current state",
  "",
  "- Owner thread: t-owner",
  "",
  "### Items",
  "",
  "| ID | Item | State | PR / issue | Needs owner | Updated |",
  "| --- | --- | --- | --- | --- | --- |",
  "| a1 | Item a1 | pending | #1 | no |  |",
  "",
].join("\n");

const VALID_CACHE = JSON.stringify({
  "acme/widgets": {
    "1": {
      state: "open",
      ts: "2026-03-20T11:55:00+00:00",
      created_at: "2026-03-01T00:00:00Z",
    },
  },
});

const nestedCache = (depth: number): string =>
  `{"acme/widgets":{"1":{"state":"open","ts":"2026-03-20T11:55:00Z","created_at":"2026-03-01T00:00:00Z"}},"d":${"[".repeat(depth)}${"]".repeat(depth)}}`;

type Mode = {
  readonly name: "PREFERENCE" | "PLAIN" | "BOARD" | "ITEM_SYNC";
  readonly kind: "board" | "item";
  readonly args: readonly string[];
  readonly assets: string;
};

const BOARD_MODE: Mode = { name: "BOARD", kind: "board", args: ["--now", NOW], assets: PLAIN };
const MODES: readonly Mode[] = [
  { name: "PREFERENCE", kind: "board", args: ["--now", NOW], assets: PREFERENCE },
  { name: "PLAIN", kind: "board", args: ["--reconcile", "--now", NOW], assets: PLAIN },
  BOARD_MODE,
  { name: "ITEM_SYNC", kind: "item", args: ["sync", "a", "--now", NOW], assets: PLAIN },
];

type CacheSetup = (cachePath: string) => void;

function makeSandbox(mode: Mode, setupCache: CacheSetup, emptyPlans = false) {
  const box = mkdtempSync(join(tmpdir(), "forge-cache-matrix-"));
  const home = join(box, "home");
  const work = join(box, "work");
  const bin = join(box, "bin");
  mkdirSync(join(home, "plans"), { recursive: true });
  mkdirSync(work);
  mkdirSync(bin);
  writeFileSync(join(bin, "gh"), GH, { mode: 0o755 });
  chmodSync(join(bin, "gh"), 0o755);
  const assetsPath = join(home, "assets.yaml");
  writeFileSync(assetsPath, mode.assets);
  if (!emptyPlans) {
    const planPath = join(home, "plans", "a.md");
    writeFileSync(planPath, mode.kind === "item" ? ITEM_PLAN : ALPHA["a.md"]);
    utimesSync(planPath, MTIME, MTIME);
  }
  const cachePath = join(home, ".forge-states.json");
  setupCache(cachePath);
  const env: Record<string, string> = {
    PATH: `${bin}:${process.env.PATH ?? ""}`,
    HOME: home,
    LANG: "C.UTF-8",
    TZ: "UTC",
  };
  return { box, home, work, assetsPath, cachePath, env };
}

function cleanupSandbox(box: string, cachePath: string): void {
  try {
    if (lstatSync(cachePath).isFile()) chmodSync(cachePath, 0o600);
  } catch {
    // Ignore absent or non-chmodable entries during cleanup.
  }
  rmSync(box, { recursive: true, force: true });
}

function runTs(mode: Mode, sb: ReturnType<typeof makeSandbox>) {
  if (mode.kind === "board") {
    return guardDefer(["board", ...mode.args], () =>
      runBoard([...mode.args], {
        cwd: sb.work,
        assetsPath: sb.assetsPath,
        home: sb.home,
        env: { ...sb.env, AO_ALLOW_PYTHON: "0" },
      }),
    );
  }
  return guardDefer(["item", ...mode.args], () =>
    runPlansItem([...mode.args], {
      cwd: sb.work,
      assetsPath: sb.assetsPath,
      home: sb.home,
      repoRoot: sb.work,
      env: { ...sb.env, AO_ALLOW_PYTHON: "0" },
    }),
  );
}

function runPy(mode: Mode, sb: ReturnType<typeof makeSandbox>) {
  const argv = mode.kind === "board" ? ["board", ...mode.args] : ["item", ...mode.args];
  return spawnSync("python3", ["-I", ORCH, ...argv], {
    cwd: sb.work,
    encoding: "utf8",
    env: {
      ...sb.env,
      AGENT_ORCHESTRATION_ASSETS: sb.assetsPath,
      PYTHONDONTWRITEBYTECODE: "1",
      _AO_HANDED_OFF: "1",
    },
  });
}

function assertExactParity(label: string, mode: Mode, setupCache: CacheSetup): void {
  const tsSb = makeSandbox(mode, setupCache);
  const pySb = makeSandbox(mode, setupCache);
  try {
    const tsRes = runTs(mode, tsSb);
    const pyRes = runPy(mode, pySb);
    assert.equal(tsRes.status, "handled", `${label} (${mode.name}): expected handled`);
    assert.equal(tsRes.exitCode, pyRes.status, `${label} (${mode.name}): exit code`);
    assert.equal(
      tsRes.stdout.replaceAll(tsSb.home, "<HOME>"),
      pyRes.stdout.replaceAll(pySb.home, "<HOME>"),
      `${label} (${mode.name}): stdout`,
    );
    assert.equal(tsRes.stderr, pyRes.stderr, `${label} (${mode.name}): stderr`);
    const tsCache = existsSync(tsSb.cachePath) ? readFileSync(tsSb.cachePath, "utf8") : undefined;
    const pyCache = existsSync(pySb.cachePath) ? readFileSync(pySb.cachePath, "utf8") : undefined;
    assert.equal(tsCache, pyCache, `${label} (${mode.name}): cache bytes`);
  } finally {
    cleanupSandbox(tsSb.box, tsSb.cachePath);
    cleanupSandbox(pySb.box, pySb.cachePath);
  }
}

function assertCleanDefer(
  label: string,
  mode: Mode,
  setupCache: CacheSetup,
  expectedReason: string,
  options?: { emptyPlans?: boolean; skipTree?: boolean },
): void {
  const sb = makeSandbox(mode, setupCache, options?.emptyPlans === true);
  try {
    const before = options?.skipTree === true ? undefined : tree(sb.box);
    const res = runTs(mode, sb);
    assert.equal(res.status, "defer", `${label} (${mode.name}): expected clean defer`);
    assert.equal(
      res.reason.startsWith("handler failed:"),
      false,
      `${label} (${mode.name}): must never fail handler (${res.reason})`,
    );
    assert.equal(res.reason, expectedReason, `${label} (${mode.name}): defer reason`);
    assert.equal(
      existsSync(`${sb.cachePath}.lock.sqlite`),
      false,
      `${label} (${mode.name}): must not create lock file`,
    );
    if (before !== undefined) {
      assert.deepEqual(tree(sb.box), before, `${label} (${mode.name}): must leave disk untouched`);
    }
  } finally {
    cleanupSandbox(sb.box, sb.cachePath);
  }
}

void test("rows 1, 2, 8: missing, valid JSON, and invalid JSON match Python across all modes", () => {
  const cases: readonly [string, CacheSetup][] = [
    ["1.missing", () => {}],
    ["2.valid", (p) => writeFileSync(p, VALID_CACHE)],
    ["8.invalid-json", (p) => writeFileSync(p, "{not json")],
  ];
  for (const [label, setupCache] of cases) {
    for (const mode of MODES) assertExactParity(label, mode, setupCache);
  }
});

void test("F2 rows 3-6: directory, symlink to /dev/null, dangling symlink, and FIFO defer cleanly without blocking", () => {
  const cases: readonly [string, CacheSetup, string, boolean][] = [
    ["3.directory", (p) => mkdirSync(p), "forge cache is not a regular file", false],
    [
      "4.symlink-dev-null",
      (p) => symlinkSync("/dev/null", p),
      "forge cache is not a regular file",
      true,
    ],
    ["5.dangling-symlink", (p) => symlinkSync(`${p}.gone`, p), "forge cache is unreadable", true],
    [
      "6.fifo",
      (p) => {
        const res = spawnSync("mkfifo", [p]);
        assert.equal(res.status, 0, "mkfifo failed");
      },
      "forge cache is not a regular file",
      true,
    ],
  ];
  for (const [label, setupCache, reason, skipTree] of cases) {
    for (const mode of MODES) {
      assertCleanDefer(label, mode, setupCache, reason, { skipTree });
    }
  }
  const targetDir = mkdtempSync(join(tmpdir(), "forge-cache-target-"));
  const targetFile = join(targetDir, "target.json");
  try {
    writeFileSync(targetFile, VALID_CACHE);
    chmodSync(targetFile, 0o644);
    assertCleanDefer(
      "4b.symlink-owned-file-mode",
      BOARD_MODE,
      (p) => symlinkSync(targetFile, p),
      "forge cache is not a regular file",
      { skipTree: true },
    );
    assert.equal(
      lstatSync(targetFile).mode & 0o777,
      0o644,
      "cleanup must not chmod symlink target",
    );
  } finally {
    rmSync(targetDir, { recursive: true, force: true });
  }
});

void test("F3 row 7: chmod 000 defers cleanly as unreadable, never handler failed: EACCES", () => {
  if (process.getuid?.() === 0) return;
  const setup000: CacheSetup = (p) => {
    writeFileSync(p, VALID_CACHE);
    chmodSync(p, 0);
  };
  for (const mode of MODES) {
    assertCleanDefer("7.chmod-000", mode, setup000, "forge cache is unreadable", {
      skipTree: true,
    });
    // Verify file mode and existence remain untouched.
    const sb = makeSandbox(mode, setup000);
    try {
      const res = runTs(mode, sb);
      assert.equal(res.status, "defer");
      assert.equal(lstatSync(sb.cachePath).mode & 0o777, 0);
    } finally {
      cleanupSandbox(sb.box, sb.cachePath);
    }
  }
  // Empty plans folder in board without --reconcile skips boardFlow and hits boardBacklog directly.
  assertCleanDefer("7.chmod-000-empty-plans", BOARD_MODE, setup000, "forge cache is unreadable", {
    emptyPlans: true,
    skipTree: true,
  });
});

void test("F1 rows 9-10: 4301-digit integer and depth 50,300 / 60,000 defer cleanly across all modes", () => {
  const cases: readonly [string, CacheSetup, string][] = [
    [
      "9.int-4301",
      (p) => writeFileSync(p, `{"x":${"9".repeat(4301)}}`),
      "Python's int digit limit decides this",
    ],
    [
      "10a.depth-50300",
      (p) => writeFileSync(p, nestedCache(50_300)),
      "JSON nests past Python's limit",
    ],
    [
      "10b.depth-60000",
      (p) => writeFileSync(p, nestedCache(60_000)),
      "JSON nests past Python's limit",
    ],
  ];
  for (const [label, setupCache, reason] of cases) {
    for (const mode of MODES) assertCleanDefer(label, mode, setupCache, reason);
  }
});

void test("F1 deep-nesting guard: realistic/threshold depths match Python; threshold+1, 4k priority_fields, and 10k defer cleanly", () => {
  const depthOnly = (n: number) => `{"d":${"[".repeat(n)}${"]".repeat(n)}}`;
  const priorityDeep = (n: number) =>
    `{"acme/widgets":{"1":{"state":"open","ts":"2026-03-20T11:55:00Z","created_at":"2026-03-01T00:00:00Z","priority_fields":{"a":${"[".repeat(n)}${"]".repeat(n)}}}}}`;

  for (const [label, raw] of [
    ["depth-20", depthOnly(20)],
    ["depth-512-threshold", depthOnly(511)],
  ] as const) {
    for (const mode of MODES) assertExactParity(label, mode, (p) => writeFileSync(p, raw));
  }

  const deepReason = "forge cache nests too deep for safe processing";
  for (const [label, raw] of [
    ["depth-513-over-threshold", depthOnly(512)],
    ["depth-10000", depthOnly(10_000)],
    ["priority-fields-4000", priorityDeep(4_000)],
  ] as const) {
    for (const mode of MODES)
      assertCleanDefer(label, mode, (p) => writeFileSync(p, raw), deepReason);
  }
});
