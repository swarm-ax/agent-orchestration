// Differential and guard tests for wiring the ledger archive summary cache into native `select`.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../tooling/process-timeout.fixture.ts";
import { cachePathForArchive, ledgerCacheDir } from "../host/ledger-cache.ts";
import { pythonRegex } from "../parity/regex.ts";
import { resetWrite, writeGuard } from "../slice-router/wrote.ts";
import { loadSelectHost, runSelect, type RoutingEnv } from "./entry.ts";

const RETAINED = 64 * 1024 * 1024;

const orch = join(import.meta.dirname, "../../../skills/agent-orchestration/scripts/orch.py");

const ASSETS = [
  "version: 1",
  "providers:",
  "  - id: claude",
  "    status: ok",
  "  - id: codex",
  "    status: ok",
  "",
].join("\n");

const REVIEW = [
  "--available",
  "claude:claude-opus-5-5,codex:gpt-6-2-sol",
  "--implementer",
  "claude-opus-5-5",
  "--complexity",
  "standard",
  "--risk",
  "low",
  "--role",
  "reviewer",
];

type Row = Record<string, unknown>;
type Sandbox = { root: string; home: string; cache: string; work: string; env: RoutingEnv };

const TS = pythonRegex('"ts":"[^"]*"', "g");
const KEY = pythonRegex('"idempotency_key":"[0-9a-f]{32}"', "g");
const IDS = pythonRegex("[0-9a-f]{32}", "g");
const masked = (text: string): string =>
  text.replaceAll(TS, '"ts":""').replaceAll(KEY, '"idempotency_key":""').replaceAll(IDS, "ID");

function captureDefer(run: () => void): { kind: "ok" } | { kind: "defer"; reason: string } {
  try {
    run();
    return { kind: "ok" };
  } catch (error) {
    return { kind: "defer", reason: error instanceof Error ? error.message : String(error) };
  }
}

const round = (at: number, ref: string, repo = "orchard"): Row => ({
  event: "review-round",
  ts: `2026-03-01T1${at}:00:00+00:00`,
  repo,
  ref,
  run_id: `run-${at}0`,
  ref_identity: { version: 1, kind: "local", namespace: repo, local_id: ref },
  round: at + 1,
  outcome: "findings",
});

const jsonl = (rows: readonly Row[]): string =>
  rows.map((row) => `${JSON.stringify(row)}\n`).join("");

function withFutureNow<T>(offsetMs: number, run: () => T): T {
  const real = Date.now;
  Date.now = () => real() + offsetMs;
  try {
    return run();
  } finally {
    Date.now = real;
  }
}

function makeEnv(home: string, cache: string, extra: Record<string, string | undefined> = {}) {
  return {
    PATH: process.env.PATH,
    HOME: home,
    XDG_CACHE_HOME: cache,
    XDG_STATE_HOME: join(home, "state"),
    AGENT_ORCHESTRATION_ASSETS: join(home, "assets.yaml"),
    LANG: "C.UTF-8",
    PYTHONDONTWRITEBYTECODE: "1",
    TZ: process.env.TZ,
    AO_HOST_ID: "h",
    GIT_CONFIG_NOSYSTEM: "1",
    ...extra,
  };
}

function makeRouting(
  work: string,
  home: string,
  env: Record<string, string | undefined>,
): RoutingEnv {
  return { cwd: work, assetsPath: join(home, "assets.yaml"), repoRoot: work, env };
}

function createSandbox(
  files: Record<string, string>,
  extraEnv: Record<string, string | undefined> = {},
): Sandbox {
  const root = mkdtempSync(join(tmpdir(), "select-ledger-cache-"));
  const home = join(root, "home");
  const cache = join(root, "xdg-cache");
  const work = join(root, "work");
  mkdirSync(join(home, "plans"), { recursive: true });
  mkdirSync(work, { recursive: true });
  writeFileSync(join(home, "assets.yaml"), ASSETS);
  for (const [name, content] of Object.entries(files)) {
    const dest = join(home, name);
    mkdirSync(join(dest, ".."), { recursive: true });
    writeFileSync(dest, content);
  }
  const env = makeEnv(home, cache, extraEnv);
  spawnSync("git", ["init", "-q"], { cwd: work, env });
  spawnSync("git", ["remote", "add", "origin", "https://github.com/acme/orchard.git"], {
    cwd: work,
    env,
  });
  writeFileSync(join(work, "AGENTS.md"), "## Orchestration\n\n- Repo-name: orchard\n");
  return { root, home, cache, work, env: makeRouting(work, home, env) };
}

function cloneSandbox(src: Sandbox, cache = join(`${src.root}-copy`, "xdg-cache")): Sandbox {
  const root = mkdtempSync(join(tmpdir(), "select-ledger-cache-copy-"));
  cpSync(src.root, root, { recursive: true });
  const home = join(root, "home");
  const work = join(root, "work");
  const env = makeEnv(home, cache, {
    ...(src.env.env.AO_LEDGER_CACHE !== undefined
      ? { AO_LEDGER_CACHE: src.env.env.AO_LEDGER_CACHE }
      : {}),
    ...(src.env.env.PYTHONINTMAXSTRDIGITS !== undefined
      ? { PYTHONINTMAXSTRDIGITS: src.env.env.PYTHONINTMAXSTRDIGITS }
      : {}),
  });
  return { root, home, cache, work, env: makeRouting(work, home, env) };
}

function runPy(box: Sandbox, args: readonly string[]) {
  const done = spawnSync("python3", ["-I", orch, "select", ...args], {
    cwd: box.work,
    env: { ...box.env.env, AO_LEDGER_CACHE: "0", _AO_HANDED_OFF: "1" },
    encoding: "utf8",
    timeout: PROCESS_HANG_TIMEOUT_MS,
  });
  return {
    code: done.status,
    stdout: masked(done.stdout),
    ledger: masked(readFileSync(join(box.home, "ledger.jsonl"), "utf8")),
  };
}

function runPort(box: Sandbox, args: readonly string[], offsetMs = 10_000) {
  resetWrite();
  const result = withFutureNow(offsetMs, () => runSelect(args, box.env));
  const marked = writeGuard(args) !== undefined;
  return {
    result,
    marked,
    ledger: masked(readFileSync(join(box.home, "ledger.jsonl"), "utf8")),
  };
}

function cleanup(...boxes: (Sandbox | undefined)[]): void {
  for (const box of boxes)
    if (box !== undefined) rmSync(box.root, { recursive: true, force: true });
}

function assertPy(out: ReturnType<typeof runPort>, py: ReturnType<typeof runPy>): void {
  assert.equal(out.result.kind, "handled");
  assert.deepEqual(
    { code: out.result.exitCode, stdout: masked(out.result.stdout), ledger: out.ledger },
    py,
  );
}

const PLAN_OWNER = `# P

## Current state

| ID | Item | PR/issue | State | Needs owner | Note | After | Decisions |
| --- | --- | --- | --- | --- | --- | --- | --- |
| A | work | cut-a | pending | yes: ship it? | | | [{"at":"2026-01-01","question":"ship it?","text":"yes"}] |
`;

void test("select cold and warm cache match Python and reuse persisted 0600 entry", () => {
  const a1 = "ledger.jsonl.archive-0000000000000001";
  const box = createSandbox({
    [a1]:
      JSON.stringify({ event: "usage", run_key: "u1", tokens: 42 }) +
      "\n" +
      jsonl([round(0, "cut-a")]),
    "ledger.jsonl": jsonl([round(1, "cut-a")]),
  });
  const [pyBox, warmBox] = [cloneSandbox(box), cloneSandbox(box, box.cache)];
  try {
    const args = [...REVIEW, "--ref", "cut-a"];
    const py = runPy(pyBox, args);
    assert.equal(py.code, 0);
    const dir = ledgerCacheDir(box.env.env);
    assert.ok(dir !== undefined && !existsSync(dir));

    const cold = runPort(box, args);
    assert.equal(cold.marked, true);
    assertPy(cold, py);

    const cacheFile = cachePathForArchive(join(box.home, a1), box.env.env);
    assert.ok(cacheFile !== undefined && existsSync(cacheFile), "cold call must write cache file");
    assert.equal(statSync(cacheFile).mode & 0o777, 0o600);
    const coldIno = statSync(cacheFile, { bigint: true }).ino;

    const warm = runPort(warmBox, args);
    assert.equal(warm.marked, true);
    assertPy(warm, py);
    assert.equal(statSync(cacheFile, { bigint: true }).ino, coldIno);

    let pendingCount = -1;
    const check = captureDefer(() => {
      pendingCount = withFutureNow(10_000, () => loadSelectHost(warmBox.env)).pending.length;
    });
    assert.equal(check.kind, "ok");
    assert.equal(pendingCount, 0);
  } finally {
    cleanup(box, pyBox, warmBox);
  }
});

void test("select invalidates cache when archive is modified after caching (normal and same-size)", () => {
  const a1 = "ledger.jsonl.archive-0000000000000001";
  const box = createSandbox({
    [a1]: jsonl([round(0, "cut-a")]),
    "ledger.jsonl": jsonl([round(1, "cut-a")]),
  });
  const pyBefore = cloneSandbox(box);
  let pyAfter: Sandbox | undefined;
  let pySameSize: Sandbox | undefined;
  try {
    const args = [...REVIEW, "--ref", "cut-a"];
    assert.equal(runPy(pyBefore, args).code, 0);
    assert.equal(runPort(box, args).result.kind, "handled");
    const cacheFile = cachePathForArchive(join(box.home, a1), box.env.env);
    assert.ok(cacheFile !== undefined && existsSync(cacheFile));
    const ino1 = statSync(cacheFile, { bigint: true }).ino;

    // Modify archive to add a 2nd round so total reaches cap (3 rounds -> exit 3).
    const archivePath = join(box.home, a1);
    writeFileSync(archivePath, jsonl([round(0, "cut-a"), round(2, "cut-a")]));
    writeFileSync(join(box.home, "ledger.jsonl"), jsonl([round(1, "cut-a")]));
    pyAfter = cloneSandbox(box);
    const pyCap = runPy(pyAfter, args);
    assert.equal(pyCap.code, 3);
    const after = runPort(box, args);
    assert.equal(after.marked, false);
    assertPy(after, pyCap);
    assert.notEqual(statSync(cacheFile, { bigint: true }).ino, ino1);

    // Same-size edit with restored mtime (invalidates via ctimeNs / anchorHash).
    const fixedTime = new Date("2026-01-01T00:00:00.000Z");
    const firstContent = jsonl([round(0, "cut-a"), round(2, "cut-a")]);
    const secondContent = jsonl([round(0, "cut-b"), round(2, "cut-b")]);
    assert.equal(firstContent.length, secondContent.length);
    writeFileSync(archivePath, firstContent);
    utimesSync(archivePath, fixedTime, fixedTime);
    const warm1 = runPort(box, args);
    assert.equal(warm1.result.kind, "handled");
    assert.equal(warm1.result.exitCode, 3);
    const ino3 = statSync(cacheFile, { bigint: true }).ino;
    writeFileSync(archivePath, secondContent);
    utimesSync(archivePath, fixedTime, fixedTime);
    pySameSize = cloneSandbox(box);
    const pyChanged = runPy(pySameSize, args);
    assert.equal(pyChanged.code, 0);
    assertPy(runPort(box, args), pyChanged);
    assert.notEqual(statSync(cacheFile, { bigint: true }).ino, ino3);
  } finally {
    cleanup(box, pyBefore, pyAfter, pySameSize);
  }
});

void test("select handles ledger rotation between calls and matches Python", () => {
  const a1 = "ledger.jsonl.archive-0000000000000001";
  const a2 = "ledger.jsonl.archive-0000000000000002";
  const box = createSandbox({
    [a1]: jsonl([round(0, "cut-a")]),
    "ledger.jsonl": jsonl([round(1, "cut-a")]),
  });
  let pyBox: Sandbox | undefined;
  try {
    const args = [...REVIEW, "--ref", "cut-a"];
    const first = runPort(box, args);
    assert.equal(first.result.kind, "handled");
    assert.equal(first.result.exitCode, 0);
    const c1 = cachePathForArchive(join(box.home, a1), box.env.env);
    assert.ok(c1 !== undefined && existsSync(c1));
    const c1Ino = statSync(c1, { bigint: true }).ino;

    renameSync(join(box.home, "ledger.jsonl"), join(box.home, a2));
    writeFileSync(join(box.home, "ledger.jsonl"), jsonl([round(2, "cut-a")]));
    pyBox = cloneSandbox(box);
    const py = runPy(pyBox, args);
    assert.equal(py.code, 3);
    assertPy(runPort(box, args), py);
    assert.equal(statSync(c1, { bigint: true }).ino, c1Ino);
    const c2 = cachePathForArchive(join(box.home, a2), box.env.env);
    assert.ok(c2 !== undefined && existsSync(c2));
  } finally {
    cleanup(box, pyBox);
  }
});

void test("select defer leaves cache folder untouched across early, archive, active, and late defers", () => {
  const a1 = "ledger.jsonl.archive-0000000000000001";
  const cases: { name: string; files: Record<string, string>; ref?: string; reason: string }[] = [
    {
      name: "owner decision",
      files: {
        [a1]: jsonl([round(0, "cut-a")]),
        "ledger.jsonl": "",
        "plans/p.md": PLAN_OWNER,
      },
      reason: "",
    },
    {
      name: "strict_invalid archive",
      files: {
        [a1]: "123\n",
        "ledger.jsonl": "",
      },
      reason: "ledger row needs Python",
    },
    {
      name: "strict_invalid active line with valid archive",
      files: {
        [a1]: jsonl([round(0, "cut-a")]),
        "ledger.jsonl": '{"event":"usage", broken\n',
      },
      reason: "ledger row needs Python",
    },
    {
      name: "late defer on pending gate with valid archive",
      ref: "#12",
      files: {
        [a1]: jsonl([round(0, "cut-a")]),
        "ledger.jsonl": "",
        "ledger.jsonl.gates.json": JSON.stringify({
          "select:orchard/#12": {
            gate: "select",
            ref: "orchard/#12",
            reason: "review-cap",
            inputs: null,
            grants: {},
            retry_after: null,
            followups: [],
          },
        }),
      },
      reason: "a pending select gate would resolve",
    },
  ];
  for (const tc of cases) {
    const box = createSandbox(tc.files);
    try {
      const before = readFileSync(join(box.home, "ledger.jsonl"), "utf8");
      const out = runPort(box, [...REVIEW, "--ref", tc.ref ?? "cut-a"]);
      assert.equal(out.marked, false, tc.name);
      if (tc.reason) {
        assert.equal(out.result.kind, "defer", tc.name);
        assert.equal(out.result.reason, tc.reason, tc.name);
      } else {
        assert.equal(out.result.kind, "handled");
        assert.ok(out.result.stdout.startsWith("owner answer: yes"));
      }
      assert.equal(existsSync(box.cache), false, `${tc.name} must not create cache folder`);
      assert.equal(readFileSync(join(box.home, "ledger.jsonl"), "utf8"), before, tc.name);
    } finally {
      rmSync(box.root, { recursive: true, force: true });
    }
  }
});

void test("select respects racy-stat guard and AO_LEDGER_CACHE=0", () => {
  const a1 = "ledger.jsonl.archive-0000000000000001";
  const content = jsonl([round(0, "cut-a")]);
  const box = createSandbox({ [a1]: content, "ledger.jsonl": "" });
  const offBox = createSandbox({ [a1]: content, "ledger.jsonl": "" }, { AO_LEDGER_CACHE: "0" });
  const pyBox = cloneSandbox(box);
  try {
    const args = [...REVIEW, "--ref", "cut-a"];
    // Run before spawning Python and touch mtime slightly ahead so load stalls cannot age past 2 s.
    const fresh = new Date(Date.now() + 5_000);
    utimesSync(join(box.home, a1), fresh, fresh);
    const racy = runPort(box, args, 0);
    assert.equal(existsSync(box.cache), false, "fresh archive must not be cached within 2s");
    const off = runPort(offBox, args, 10_000);
    assert.equal(existsSync(offBox.cache), false, "AO_LEDGER_CACHE=0 must not create cache");
    const py = runPy(pyBox, args);
    assertPy(racy, py);
    assertPy(off, py);
  } finally {
    cleanup(box, offBox, pyBox);
  }
});

void test("select cache write failure never changes output or exit code", () => {
  const a1 = "ledger.jsonl.archive-0000000000000001";
  const box = createSandbox({ [a1]: jsonl([round(0, "cut-a")]), "ledger.jsonl": "" });
  const pyBox = cloneSandbox(box);
  try {
    writeFileSync(box.cache, "not a directory");
    const args = [...REVIEW, "--ref", "cut-a"];
    assertPy(runPort(box, args), runPy(pyBox, args));
    assert.equal(readFileSync(box.cache, "utf8"), "not a directory");
  } finally {
    cleanup(box, pyBox);
  }
});

void test("select enforces retained-size cap across archives alone and archives plus active file", () => {
  const half = Math.floor(RETAINED / 2) + 1024;
  const line = (size: number, tag: string): string =>
    `{"event":"select","ts":"2026-03-01T10:00:00+00:00","note":"${tag}${"a".repeat(size)}"}\n`;
  const a1 = "ledger.jsonl.archive-0000000000000001";
  const cases = [
    { name: "archive alone", files: { [a1]: line(RETAINED + 1024, "arch"), "ledger.jsonl": "" } },
    {
      name: "archive plus active",
      files: { [a1]: line(half, "arch"), "ledger.jsonl": line(half, "act") },
    },
  ];
  for (const tc of cases) {
    const box = createSandbox(tc.files);
    try {
      const out = runPort(box, [...REVIEW, "--ref", "cut-a"]);
      assert.equal(out.marked, false, tc.name);
      assert.deepEqual(
        out.result,
        { kind: "defer", reason: "ledger keeps too much in memory" },
        tc.name,
      );
      assert.equal(existsSync(box.cache), false, tc.name);
    } finally {
      rmSync(box.root, { recursive: true, force: true });
    }
  }
});

void test("select bypasses ledger cache when PYTHONINTMAXSTRDIGITS is set", () => {
  const a1 = "ledger.jsonl.archive-0000000000000001";
  const box = createSandbox(
    { [a1]: jsonl([round(0, "cut-a")]), "ledger.jsonl": "" },
    { PYTHONINTMAXSTRDIGITS: "4300" },
  );
  const pyBox = cloneSandbox(box);
  try {
    const args = [...REVIEW, "--ref", "cut-a"];
    assertPy(runPort(box, args), runPy(pyBox, args));
    assert.equal(existsSync(box.cache), false);
  } finally {
    cleanup(box, pyBox);
  }
});

void test("select defers when archive layout changes during read", () => {
  const a1 = "ledger.jsonl.archive-0000000000000001";
  const a2 = "ledger.jsonl.archive-0000000000000002";
  const cases: { name: string; mutate: (home: string) => void; reason: string }[] = [
    {
      name: "new archive added",
      mutate: (home) => writeFileSync(join(home, a2), jsonl([round(2, "cut-a")])),
      reason: "ledger layout changed during scan",
    },
    {
      name: "active file replaced",
      mutate: (home) => {
        renameSync(join(home, "ledger.jsonl"), join(home, a2));
        writeFileSync(join(home, "ledger.jsonl"), "");
      },
      reason: "ledger changed",
    },
    {
      name: "active file replaced without new archive",
      mutate: (home) => {
        const next = join(home, "ledger.jsonl.tmp");
        writeFileSync(next, "");
        renameSync(next, join(home, "ledger.jsonl"));
      },
      reason: "ledger changed",
    },
    {
      name: "rollup appeared",
      mutate: (home) => writeFileSync(join(home, "ledger.jsonl.rollup-0001"), ""),
      reason: "ledger layout changed during scan",
    },
  ];
  for (const tc of cases) {
    const box = createSandbox({
      [a1]: jsonl([round(0, "cut-a")]),
      "ledger.jsonl": jsonl([round(1, "cut-a")]),
    });
    try {
      const result = captureDefer(() => {
        withFutureNow(10_000, () =>
          loadSelectHost(box.env, "", undefined, { afterRead: () => tc.mutate(box.home) }),
        );
      });
      assert.deepEqual(result, { kind: "defer", reason: tc.reason }, tc.name);
      assert.equal(existsSync(box.cache), false, tc.name);
    } finally {
      rmSync(box.root, { recursive: true, force: true });
    }
  }
});

void test("loadSelectHost never writes cache dir on its own", () => {
  const a1 = "ledger.jsonl.archive-0000000000000001";
  const box = createSandbox({
    [a1]: jsonl([round(0, "cut-a")]),
    "ledger.jsonl": "",
  });
  try {
    const res = captureDefer(() => {
      const host = withFutureNow(10_000, () => loadSelectHost(box.env));
      assert.equal(host.pending.length, 1);
    });
    assert.equal(res.kind, "ok");
    assert.equal(existsSync(box.cache), false);
    assert.equal(readdirSync(box.home).includes("xdg-cache"), false);
  } finally {
    rmSync(box.root, { recursive: true, force: true });
  }
});
