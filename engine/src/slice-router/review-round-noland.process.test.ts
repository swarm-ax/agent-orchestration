import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../tooling/process-timeout.fixture.ts";
import { readRecords } from "./record.ts";
import { approved, PROVEN } from "./stages.ts";
import { invocation } from "./wire-root.ts";

const cli = new URL("../cli.ts", import.meta.url).pathname;
const bridgePath = new URL("../../bridge.py", import.meta.url).pathname;
const box = realpathSync(mkdtempSync(join(tmpdir(), "ao-r4a-noland-")));
after(() => rmSync(box, { recursive: true, force: true }));

function makeRepo(name: string) {
  const dir = join(box, name);
  const gitHome = join(box, `git-home-${name}`);
  mkdirSync(dir, { recursive: true });
  mkdirSync(gitHome, { recursive: true });
  const env = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: gitHome,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.invalid",
    GIT_AUTHOR_DATE: "2026-12-01T00:00:00Z",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.invalid",
    GIT_COMMITTER_DATE: "2026-12-01T00:00:00Z",
  };
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: dir, env, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main", "--template=");
  writeFileSync(join(dir, "AGENTS.md"), "## Orchestration\n- Repo-name: demo\n");
  writeFileSync(join(dir, "app.ts"), "export const v = 1;\n");
  git("add", "-A");
  git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  writeFileSync(join(dir, "app.ts"), "export const v = 2;\n");
  git("add", "-A");
  git("commit", "-qm", "change");
  return { dir, base, head: git("rev-parse", "HEAD") };
}

function makeSandbox(name: string, assetsText = "version: 1\n") {
  const home = join(box, `home-${name}`);
  const cfg = join(home, ".config/agent-orchestration");
  const state = join(home, ".local/state");
  const codexHome = join(home, ".codex");
  const claudeDir = join(home, ".claude");
  mkdirSync(cfg, { recursive: true });
  mkdirSync(join(state, "agent-orchestration"), { recursive: true });
  mkdirSync(codexHome, { recursive: true });
  mkdirSync(claudeDir, { recursive: true });
  const assets = join(cfg, "assets.yaml");
  const ledger = join(cfg, "ledger.jsonl");
  const lineageDb = join(cfg, "lineage.db");
  writeFileSync(assets, assetsText);
  writeFileSync(ledger, "");
  writeFileSync(join(state, "agent-orchestration", "host-id"), "host-r4a\n");
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: home,
    CODEX_HOME: codexHome,
    CLAUDE_CONFIG_DIR: claudeDir,
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_STATE_HOME: state,
    AGENT_ORCHESTRATION_ASSETS: assets,
    AO_HOST_ID: "host-r4a",
    AO_LEDGER_INDEX: "0",
    AO_NO_DAEMON: "1",
    AO_ENGINE: "hybrid",
    AO_ENGINE_SHADOW: "1",
    LANG: "C.UTF-8",
    PYTHONDONTWRITEBYTECODE: "1",
  };
  return { home, state, assets, ledger, lineageDb, env };
}

const landSpyHook = join(box, "land-spy-hook.mjs");
writeFileSync(
  landSpyHook,
  `import { registerHooks } from "node:module";

const mark = process.env.AO_LAND_SPY_MARK ?? "";
registerHooks({
  load(url, context, nextLoad) {
    const out = nextLoad(url, context);
    if (mark !== "" && url.endsWith("/commands/landing/entry-p9b.ts")) {
      const src = typeof out.source === "string" ? out.source : Buffer.from(out.source).toString("utf8");
      const marker = "clearArchiveMemo();";
      if (!src.includes(marker)) throw new Error("landSpyHook: marker missing in entry-p9b.ts");
      const wrapped =
        'import { appendFileSync as __aoSpyAppend } from "node:fs";\\n' +
        src.replace(
          marker,
          'if (process.env.AO_LAND_SPY_MARK) __aoSpyAppend(process.env.AO_LAND_SPY_MARK, "landCheckNamespace\\\\n");\\n  ' + marker,
        );
      return { ...out, source: wrapped };
    }
    if (mark !== "" && url.endsWith("/commands/landing/precheck-land.ts")) {
      const src = typeof out.source === "string" ? out.source : Buffer.from(out.source).toString("utf8");
      const marker = "const { a, path, repoDir, ref, record, assets } = ctx;";
      if (!src.includes(marker)) throw new Error("landSpyHook: marker missing in precheck-land.ts");
      const wrapped =
        'import { appendFileSync as __aoSpyAppend } from "node:fs";\\n' +
        src.replace(
          marker,
          'if (process.env.AO_LAND_SPY_MARK) __aoSpyAppend(process.env.AO_LAND_SPY_MARK, "precheckLandBeforeWrite\\\\n");\\n  ' + marker,
        );
      return { ...out, source: wrapped };
    }
    return out;
  },
});
`,
);

const spyBin = join(box, "spy-py-bin");
mkdirSync(spyBin, { recursive: true });
writeFileSync(
  join(spyBin, "python3"),
  `#!/bin/sh
set -eu
if [ -n "\${AO_EXPECT_UNTOUCHED_LEDGER:-}" ]; then
  if [ -s "$AO_EXPECT_UNTOUCHED_LEDGER" ]; then
    echo "native wrote ledger before Python ran" >&2
    exit 99
  fi
  for side in "$AO_EXPECT_UNTOUCHED_LEDGER.gates.json" "$AO_EXPECT_UNTOUCHED_LEDGER.reviews.lock.sqlite" "$AO_EXPECT_UNTOUCHED_LINEAGE"; do
    if [ -e "$side" ]; then
      echo "native created $side before Python ran" >&2
      exit 99
    fi
  done
fi
for arg in "$@"; do
  printf '%s\\n' "$arg"
done > "$AO_PY_ARGS_FILE"
echo bridge-ran
`,
);
chmodSync(join(spyBin, "python3"), 0o755);

const assertNoWrites = (sb: ReturnType<typeof makeSandbox>, label: string) => {
  assert.equal(statSync(sb.ledger).size, 0, `${label}: ledger must stay empty`);
  assert.equal(existsSync(`${sb.ledger}.gates.json`), false, `${label}: no .gates.json`);
  assert.equal(
    existsSync(`${sb.ledger}.reviews.lock.sqlite`),
    false,
    `${label}: no .reviews.lock.sqlite`,
  );
  assert.equal(existsSync(sb.lineageDb), false, `${label}: no lineage.db`);
};

const fakeAdapter = join(box, "fake-adapter.sh");
writeFileSync(fakeAdapter, '#!/bin/sh\necho "{}"\n', { mode: 0o755 });

void test("CRA R4a Control 1: every --land prefix form defers to Python in hybrid with 0 landCheckNamespace calls and 0 native writes", () => {
  const repo = makeRepo("control1-neg");
  const baseArgs = (sb: ReturnType<typeof makeSandbox>) => [
    "--ref",
    "PR-land-1",
    "--run-id",
    "r1",
    "--base",
    repo.base,
    "--head",
    repo.head,
    "--result",
    "clean",
    "--risk",
    "low",
    "--adapter",
    fakeAdapter,
    "--evidence",
    "unit:passed",
    "--repo-dir",
    repo.dir,
    "--ledger",
    sb.ledger,
    "--now",
    "2026-12-25T10:00:00Z",
  ];
  const cases: readonly (readonly [
    name: string,
    build: (sb: ReturnType<typeof makeSandbox>) => string[],
    expectRecordedDefer: boolean,
  ])[] = [
    ["--la", (sb) => ["review-round", "--la", ...baseArgs(sb)], true],
    ["--lan", (sb) => ["review-round", "--lan", ...baseArgs(sb)], true],
    ["--land", (sb) => ["review-round", "--land", ...baseArgs(sb)], true],
    ["--la=1", (sb) => ["review-round", "--la=1", ...baseArgs(sb)], true],
    ["--la=", (sb) => ["review-round", "--la=", ...baseArgs(sb)], true],
    ["--lan=true", (sb) => ["review-round", "--lan=true", ...baseArgs(sb)], true],
    ["--land=1", (sb) => ["review-round", "--land=1", ...baseArgs(sb)], true],
    ["--land=", (sb) => ["review-round", "--land=", ...baseArgs(sb)], true],
    [
      "--la before --repo",
      (sb) => ["review-round", "--la", "--repo", "demo", ...baseArgs(sb)],
      true,
    ],
    [
      "--lan after --repo",
      (sb) => ["review-round", "--repo", "demo", ...baseArgs(sb), "--lan"],
      true,
    ],
    [
      "positional before --land",
      (sb) => ["review-round", "extra-pos", "--land", ...baseArgs(sb)],
      true,
    ],
    ["positional after --la", (sb) => ["review-round", ...baseArgs(sb), "--la", "extra-pos"], true],
    ["--land after --", (sb) => ["review-round", ...baseArgs(sb), "--", "--land"], true],
    ["--la after --", (sb) => ["review-round", ...baseArgs(sb), "--", "--la"], true],
    [
      "after --harness t3 with --la",
      (sb) => ["--harness", "t3", "review-round", "--la", ...baseArgs(sb)],
      false,
    ],
    [
      "after --harness=t3 with --land",
      (sb) => ["--harness=t3", "review-round", "--land", ...baseArgs(sb)],
      false,
    ],
    [
      "after --harness codex with --lan=1",
      (sb) => ["--harness", "codex", "review-round", "--lan=1", ...baseArgs(sb)],
      false,
    ],
    [
      "after --har t3 + --repo with --la=x",
      (sb) => ["--har", "t3", "review-round", "--repo", "demo", "--la=x", ...baseArgs(sb)],
      false,
    ],
  ];

  for (const [idx, [label, build, expectRecordedDefer]] of cases.entries()) {
    const sb = makeSandbox(`c1-${idx}`);
    const argv = build(sb);
    const landMark = join(sb.home, "land-called.mark");
    const pyArgs = join(sb.home, "py-args.txt");
    const done = spawnSync(process.execPath, ["--import", landSpyHook, cli, ...argv], {
      cwd: repo.dir,
      encoding: "utf8",
      timeout: PROCESS_HANG_TIMEOUT_MS,
      env: {
        ...sb.env,
        PATH: `${spyBin}:${sb.env.PATH ?? ""}`,
        AO_LAND_SPY_MARK: landMark,
        AO_PY_ARGS_FILE: pyArgs,
        AO_EXPECT_UNTOUCHED_LEDGER: sb.ledger,
        AO_EXPECT_UNTOUCHED_LINEAGE: sb.lineageDb,
      },
    });
    assert.equal(
      existsSync(landMark),
      false,
      `${label}: landCheckNamespace/precheckLandBeforeWrite must have 0 calls (saw: ${existsSync(landMark) ? readFileSync(landMark, "utf8").trim() : ""})`,
    );
    assert.equal(done.status, 0, `${label}: ${done.stderr}`);
    assert.equal(done.stdout, "bridge-ran\n", `${label}: must defer to Python`);
    assertNoWrites(sb, label);
    assert.equal(
      approved(invocation(argv, sb.env).argv),
      false,
      `${label}: approved() must reject after stripping leading --harness`,
    );
    const received = readFileSync(pyArgs, "utf8").split("\n").slice(0, -1);
    assert.deepEqual(received, ["-I", bridgePath, "--cli", ...argv], `${label}: bridge argv`);
    if (expectRecordedDefer) {
      const { records } = readRecords(sb.env);
      const rr = records.filter((r) => r.command === "review-round");
      assert.equal(rr.length, 1, `${label}: expected 1 recorded call`);
      assert.equal(rr[0]?.stage, null, `${label}: stage must be null`);
      assert.equal(rr[0].defer, "stage not approved", `${label}: defer reason`);
      assert.equal(rr[0].shadow, undefined, `${label}: no shadow`);
    }
  }
});

void test("CRA R4a Control 1: ambiguous --l fails closed with exit 2, 0 landCheckNamespace calls, and 0 native writes", () => {
  const repo = makeRepo("control1-ambig-l");
  const sb = makeSandbox("c1-ambig-l");
  const landMark = join(sb.home, "land-called.mark");
  const argv = [
    "review-round",
    "--l",
    "--ref",
    "PR-ambig",
    "--run-id",
    "r1",
    "--base",
    repo.base,
    "--head",
    repo.head,
    "--result",
    "clean",
    "--risk",
    "low",
    "--evidence",
    "unit:passed",
    "--repo-dir",
    repo.dir,
    "--ledger",
    sb.ledger,
  ];
  const done = spawnSync(process.execPath, ["--import", landSpyHook, cli, ...argv], {
    cwd: repo.dir,
    encoding: "utf8",
    timeout: PROCESS_HANG_TIMEOUT_MS,
    env: { ...sb.env, AO_LAND_SPY_MARK: landMark },
  });
  assert.equal(done.status, 2, done.stderr);
  assert.equal(done.stdout, "");
  assert.ok(done.stderr.includes("ambiguous option: --l could match"), done.stderr);
  assert.equal(existsSync(landMark), false, "--l must never invoke landCheckNamespace");
  assertNoWrites(sb, "--l");
});

void test("CRA R4a Control 1: ordinary review-round forms (including --ledger and --le) run natively in hybrid", () => {
  const repo = makeRepo("control1-pos");
  const cases: readonly (readonly [
    name: string,
    build: (sb: ReturnType<typeof makeSandbox>) => string[],
    expectedStdout: string,
  ])[] = [
    [
      "full round with --ledger",
      (sb) => [
        "review-round",
        "--ref",
        "PR-pos-1",
        "--run-id",
        "r1",
        "--base",
        repo.base,
        "--head",
        repo.head,
        "--result",
        "clean",
        "--evidence",
        "unit:passed",
        "--repo-dir",
        repo.dir,
        "--ledger",
        sb.ledger,
        "--now",
        "2026-12-25T10:00:00Z",
      ],
      "round: 1/3 for PR-pos-1",
    ],
    [
      "self-review with abbreviated --le",
      (sb) => [
        "review-round",
        "--self",
        "--ref",
        "PR-pos-2",
        "--run-id",
        "s1",
        "--repo-dir",
        repo.dir,
        "--le",
        sb.ledger,
        "--now",
        "2026-12-25T10:00:00Z",
      ],
      "self-review: 1/2 for PR-pos-2",
    ],
    [
      "self-review with --ledger=",
      (sb) => [
        "review-round",
        "--self",
        "--ref",
        "PR-pos-3",
        "--run-id",
        "s2",
        "--repo-dir",
        repo.dir,
        `--ledger=${sb.ledger}`,
        "--now",
        "2026-12-25T10:00:00Z",
      ],
      "self-review: 1/2 for PR-pos-3",
    ],
  ];

  for (const [idx, [label, build, expectedStdout]] of cases.entries()) {
    const sb = makeSandbox(`c1-pos-${idx}`);
    const landMark = join(sb.home, "land-called.mark");
    const pyArgs = join(sb.home, "py-args.txt");
    const argv = build(sb);
    const done = spawnSync(process.execPath, ["--import", landSpyHook, cli, ...argv], {
      cwd: repo.dir,
      encoding: "utf8",
      timeout: PROCESS_HANG_TIMEOUT_MS,
      env: {
        ...sb.env,
        PATH: `${spyBin}:${sb.env.PATH ?? ""}`,
        AO_LAND_SPY_MARK: landMark,
        AO_PY_ARGS_FILE: pyArgs,
      },
    });
    assert.equal(done.status, 0, `${label}: ${done.stderr}`);
    assert.ok(done.stdout.includes(expectedStdout), `${label}: ${done.stdout}`);
    assert.equal(existsSync(pyArgs), false, `${label}: hybrid must not fall back to Python`);
    assert.equal(existsSync(landMark), false, `${label}: ordinary round must not call land-check`);
    const rows = readFileSync(sb.ledger, "utf8")
      .split("\n")
      .filter((l) => l !== "");
    assert.equal(rows.length, 1, `${label}: expected 1 ledger row`);
    const { records } = readRecords(sb.env);
    const rr = records.filter((r) => r.command === "review-round");
    assert.equal(rr.length, 1, `${label}: expected 1 engine-calls row`);
    assert.equal(rr[0]?.stage, 1, `${label}: stage 1`);
    assert.equal(rr[0].exit, 0, `${label}: exit 0`);
    assert.equal(rr[0].defer, undefined, `${label}: no defer`);
  }
});

void test("CRA R4a Control 7: land-check stays out of hybrid and defers to Python with 0 native writes", () => {
  assert.equal(PROVEN.has("land-check"), false);
  const repo = makeRepo("control7-land-check");
  const sb = makeSandbox("c7-land-check");
  const landMark = join(sb.home, "land-called.mark");
  const pyArgs = join(sb.home, "py-args.txt");
  const argv = [
    "land-check",
    "--ref",
    "PR-lc-1",
    "--risk",
    "low",
    "--repo",
    repo.dir,
    "--ledger",
    sb.ledger,
  ];
  const done = spawnSync(process.execPath, ["--import", landSpyHook, cli, ...argv], {
    cwd: repo.dir,
    encoding: "utf8",
    timeout: PROCESS_HANG_TIMEOUT_MS,
    env: {
      ...sb.env,
      PATH: `${spyBin}:${sb.env.PATH ?? ""}`,
      AO_LAND_SPY_MARK: landMark,
      AO_PY_ARGS_FILE: pyArgs,
      AO_EXPECT_UNTOUCHED_LEDGER: sb.ledger,
      AO_EXPECT_UNTOUCHED_LINEAGE: sb.lineageDb,
    },
  });
  assert.equal(done.status, 0, done.stderr);
  assert.equal(done.stdout, "bridge-ran\n");
  assert.equal(existsSync(landMark), false);
  assertNoWrites(sb, "land-check");
  const { records } = readRecords(sb.env);
  const lc = records.filter((r) => r.command === "land-check");
  assert.equal(lc.length, 1);
  assert.equal(lc[0]?.stage, null);
  assert.equal(lc[0].defer, "stage not approved");
});

void test("installed launcher routes released review-round natively without AO_ENGINE and defers --land via noLand", () => {
  const launcher = new URL("../../../skills/agent-orchestration/scripts/orch", import.meta.url)
    .pathname;
  const repo = makeRepo("released-launcher");
  const wrapper = join(box, "released-engine-wrapper.sh");
  writeFileSync(
    wrapper,
    `#!/bin/sh\nexec "${process.execPath}" --import "${landSpyHook}" "${cli}" "$@"\n`,
    { mode: 0o755 },
  );
  const runLauncher = (sb: ReturnType<typeof makeSandbox>, args: string[], extra = {}) => {
    const env: Record<string, string> = {
      ...sb.env,
      AO_OFFLINE: "1",
      AO_BIN_PATH: wrapper,
      ...extra,
    };
    delete env.AO_ENGINE;
    delete env.AO_ENGINE_SHADOW;
    return spawnSync("/bin/sh", [launcher, ...args], {
      cwd: repo.dir,
      encoding: "utf8",
      timeout: PROCESS_HANG_TIMEOUT_MS,
      env,
    });
  };
  const sbNative = makeSandbox("launcher-native");
  const pyNative = join(sbNative.home, "py-native.txt");
  const markNative = join(sbNative.home, "land-native.mark");
  const nativeDone = runLauncher(
    sbNative,
    [
      "review-round",
      "--self",
      "--ref",
      "PR-rel-1",
      "--run-id",
      "s1",
      "--repo-dir",
      repo.dir,
      "--ledger",
      sbNative.ledger,
      "--now",
      "2026-12-25T10:00:00Z",
    ],
    {
      PATH: `${spyBin}:${sbNative.env.PATH ?? ""}`,
      AO_PY_ARGS_FILE: pyNative,
      AO_LAND_SPY_MARK: markNative,
    },
  );
  assert.equal(nativeDone.status, 0, nativeDone.stderr);
  assert.ok(nativeDone.stdout.includes("self-review: 1/2 for PR-rel-1"), nativeDone.stdout);
  assert.equal(existsSync(pyNative), false, "released review-round must not invoke Python");
  assert.equal(existsSync(markNative), false);
  for (const [idx, flag] of ["--land", "--la", "--la=1"].entries()) {
    const sbLand = makeSandbox(`launcher-land-${idx}`);
    const pyLand = join(sbLand.home, "py-land.txt");
    const markLand = join(sbLand.home, "land.mark");
    const done = runLauncher(
      sbLand,
      [
        "review-round",
        flag,
        "--ref",
        "PR-rel-land",
        "--run-id",
        "r1",
        "--base",
        repo.base,
        "--head",
        repo.head,
        "--result",
        "clean",
        "--risk",
        "low",
        "--adapter",
        fakeAdapter,
        "--evidence",
        "unit:passed",
        "--repo-dir",
        repo.dir,
        "--ledger",
        sbLand.ledger,
        "--now",
        "2026-12-25T10:00:00Z",
      ],
      {
        PATH: `${spyBin}:${sbLand.env.PATH ?? ""}`,
        AO_PY_ARGS_FILE: pyLand,
        AO_LAND_SPY_MARK: markLand,
        AO_EXPECT_UNTOUCHED_LEDGER: sbLand.ledger,
        AO_EXPECT_UNTOUCHED_LINEAGE: sbLand.lineageDb,
      },
    );
    assert.equal(done.status, 0, `${flag}: ${done.stderr}`);
    assert.equal(done.stdout, "bridge-ran\n", `${flag}: launcher must defer --land to Python`);
    assert.equal(existsSync(markLand), false, `${flag}: 0 landCheckNamespace calls`);
    assertNoWrites(sbLand, `launcher ${flag}`);
  }
});
