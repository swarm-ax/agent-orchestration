import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../../tooling/process-timeout.fixture.ts";
import { runRetroUpstream } from "./entry.ts";
import {
  BOUND,
  build,
  c,
  fdCount,
  filing,
  later,
  live,
  orch,
  register,
  retro,
  rows,
  snapshot,
  start,
  T0,
  TARGET,
  timed,
  tracked,
  TRACKER,
  unlock,
  via,
  type Case,
} from "./harness.process.test.ts";

const python = spawnSync("python3", ["-c", "import sys; print(sys.executable)"], {
  encoding: "utf8",
});
const PYTHON = python.stdout.trim();

const cases: Case[] = [
  // flag refusals: decided before any state is read, nothing is written
  c("needs a repo", retro("--upstream", TRACKER, "--claim", "c1")),
  c("needs a claim", retro("--repo", "r", "--upstream", TRACKER)),
  c("rows", retro("--repo", "r", "--upstream", TRACKER, "--claim", "c", "--rows", "1")),
  c("issue", retro("--repo", "r", "--upstream", TRACKER, "--claim", "c", "--issue", "#4")),
  c("release", retro("--repo", "r", "--upstream", TRACKER, "--claim", "c", "--release")),
  c("owner approval", retro("--repo", "r", "--upstream", TRACKER, "--owner-approved", "ref")),
  c("severity", retro("--repo", "r", "--upstream", TRACKER, "--claim", "c", "--severity", "P1")),
  c("head", retro("--repo", "r", "--upstream", TRACKER, "--claim", "c", "--head", "abc")),
  c("base", retro("--repo", "r", "--upstream", TRACKER, "--claim", "c", "--base", "main")),
  c("diff base", retro("--repo", "r", "--upstream", TRACKER, "--claim", "c", "--diff-base", "m")),
  c(
    "signature",
    retro("--repo", "r", "--upstream", TRACKER, "--claim", "c", "--signature", "k:s:r"),
  ),
  c(
    "owner approval wins",
    retro("--repo", "r", "--upstream", "u", "--owner-approved", "x", "--severity", "P0"),
  ),
  c(
    "severity wins over head",
    retro("--repo", "r", "--upstream", "u", "--severity", "P0", "--head", "h"),
  ),
  c("head wins over a missing claim", retro("--repo", "r", "--upstream", "u", "--head", "h")),
  c(
    "missing claim wins over diff base",
    retro("--repo", "r", "--upstream", "u", "--diff-base", "m"),
  ),
  c(
    "filing flags win over diff base",
    retro("--repo", "r", "--upstream", "u", "--claim", "c", "--rows", "1", "--diff-base", "m"),
  ),
  c("target without upstream still refuses", retro("--repo", "r", "--target-repo", "o/r")),
  // Flags can refuse without a lock. A modeled ledger decision can initialize it.
  c("empty sandbox", via()),
  c(
    "empty sandbox with the clock",
    retro("--repo", "demo-app", "--claim", "c1", "--upstream", TRACKER),
  ),
  c(
    "glued flags",
    retro("--repo=demo-app", "--claim=c1", `--upstream=${TRACKER}`, `--target-repo=${TARGET}`),
  ),
  c(
    "flags in another order",
    retro("--target-repo", TARGET, "--upstream", TRACKER, "--claim", "c1", "--repo", "demo-app"),
  ),
  c("existing assets directory", via(), { emptyAssetsDir: true }),
  c("assets override", via(), { assetsEnv: "elsewhere/deep/assets.yaml" }),
  c("empty ledger", via(), { ledger: "" }),
  c("only blank lines", via(), { ledger: "\n\n\n" }),
  c("unrelated rows", via(), {
    ledger: rows({ event: "select", ref: "x" }, { event: "friction", repo: "demo-app" }),
  }),
  c(
    "repo named like the checkout",
    retro("--repo", "work", "--claim", "c", "--upstream", TRACKER),
    { workName: "work" },
  ),
  c(
    "repo named like another checkout",
    retro("--repo", "demo-app", "--claim", "c", "--upstream", TRACKER),
    { workName: "demo-app" },
  ),
  c("public lock already there", via(), {
    ...later,
    umask: 0o022,
    home: { "ledger.jsonl.retro.lock.sqlite": "" },
  }),
  c("private empty lock already there", via(), {
    home: { "ledger.jsonl.retro.lock.sqlite": "" },
    prepare: (box) => chmodSync(join(box.adir, "ledger.jsonl.retro.lock.sqlite"), 0o600),
  }),
  c("lock file of an earlier release", via(), { home: { "ledger.jsonl.retro.lock": "" } }),
  c("private lock with content", via(), {
    umask: 0o077,
    home: { "ledger.jsonl.retro.lock.sqlite": "kept" },
  }),
  c("linked home", via(), { linkedHome: true }),
  c("linked home with a ledger", timed(), tracked(BOUND, { linkedHome: true })),
  c(
    "an empty assets variable",
    timed("--upstream-issue", TRACKER),
    tracked(BOUND, { env: { AGENT_ORCHESTRATION_ASSETS: "" } }),
  ),
  c(
    "a very long tracking URL",
    retro(
      "--repo",
      "demo-app",
      "--claim",
      "c1",
      "--upstream",
      "https://github.com/" + "a".repeat(60000) + "/b/issues/1",
    ),
    tracked(BOUND),
  ),
  c("python3 alone on PATH", via(), {
    prepare: (box) => {
      mkdirSync(join(box.top, "bin"));
      symlinkSync(PYTHON, join(box.top, "bin", "python3"));
      box.env.PATH = join(box.top, "bin");
    },
  }),
  c("ledger lock beside", via(), {
    ledger: BOUND,
    home: { "ledger.jsonl.write.lock.sqlite": "" },
  }),
  c("old ledger lock beside", via(), { ledger: BOUND, home: { "ledger.jsonl.lock": "" } }),
  c("umask 077", via(), { umask: 0o077 }),
  c("umask 0", via(), { umask: 0 }),
  c("umask 027 with a ledger", via(), { umask: 0o027, ledger: BOUND, ...live }),
  c("ledger without a trailing newline", via(), { ledger: JSON.stringify(start()) }),
  c("lock is read-only", via(), {
    ...later,
    home: { "ledger.jsonl.retro.lock.sqlite": "" },
    prepare: (box) => chmodSync(join(box.adir, "ledger.jsonl.retro.lock.sqlite"), 0o400),
  }),
  c("lock without access", via(), {
    ...later,
    needsUser: true,
    home: { "ledger.jsonl.retro.lock.sqlite": "" },
    prepare: (box) => chmodSync(join(box.adir, "ledger.jsonl.retro.lock.sqlite"), 0),
  }),
  c("directory without write access", via(), {
    needsUser: true,
    emptyAssetsDir: true,
    prepare: (box) => chmodSync(box.adir, 0o500),
  }),
  // lines the oracle skips
  c(
    "junk lines between rows",
    timed(),
    tracked(
      "garbage\n" +
        JSON.stringify(start()) +
        '\n\n[1]\n7\n"s"\nnull\n{"a":\n' +
        JSON.stringify(filing()) +
        "\n{",
      live,
    ),
  ),
  c(
    "duplicate keys",
    timed(),
    tracked(
      '{"event":"retro","phase":"start","repo":"x","repo":"demo-app","ts":"' +
        T0 +
        '","claim":"c1"}\n' +
        JSON.stringify(filing()) +
        "\n",
      live,
    ),
  ),
  c(
    "escaped keys and values",
    timed(),
    tracked(
      '{"ev\\u0065nt":"retro","phase":"st\\u0061rt","repo":"demo-app","ts":"' +
        T0 +
        '","claim":"c1"}\n' +
        JSON.stringify(filing()) +
        "\n",
      live,
    ),
  ),
  c(
    "proto keys",
    timed(),
    tracked('{"__proto__":{"event":"retro"},"constructor":1}\n' + BOUND, live),
  ),
  c(
    "unicode in unrelated rows",
    timed(),
    tracked(rows({ event: "friction", note: "héllo ☃ 𝄞" }) + BOUND, live),
  ),
  c("byte order mark on the first row", timed(), tracked("\ufeff" + BOUND, live)),
  c(
    "tabs between tokens",
    timed(),
    tracked("\t" + JSON.stringify(start()) + "\t\n" + JSON.stringify(filing()) + "\n", live),
  ),
  c(
    "big integers",
    timed(),
    tracked(
      rows({ event: "x", n: 1e300 }) + '{"event":"x","n":123456789012345678901234567890}\n' + BOUND,
      live,
    ),
  ),
  c("ledger with NaN", timed(), tracked('{"event":"x","n":NaN}\n' + BOUND, { ...live, ...later })),
  c(
    "ledger with Infinity",
    timed(),
    tracked('{"event":"x","n":-Infinity}\n' + BOUND, { ...live, ...later }),
  ),
  c("NaN inside a string", timed(), tracked('{"event":"x","n":"NaN"}\n' + BOUND, live)),
  c(
    "huge integer",
    timed(),
    tracked('{"event":"x","n":' + "9".repeat(4500) + "}\n" + BOUND, { ...live, ...later }),
  ),
  c(
    "deep nesting",
    timed(),
    tracked('{"event":"x","n":' + "[".repeat(300) + "]".repeat(300) + "}\n" + BOUND, {
      ...live,
      ...later,
    }),
  ),
  c("carriage returns", timed(), tracked(BOUND.replaceAll("\n", "\r\n"), live)),
  c(
    "invalid UTF-8",
    timed(),
    tracked("", {
      ...live,
      ...later,
      ledger: Buffer.concat([Buffer.from(BOUND), Buffer.from([0xff, 0x0a])]),
    }),
  ),
  c("a ledger of 1 MiB", timed(), tracked(BOUND + " ".repeat((1 << 20) - BOUND.length), live)),
  c("a ledger over 1 MiB", timed(), tracked(BOUND + " ".repeat(1 << 20), live)),
  // anything else the oracle reads defers and leaves the sandbox alone
  c("assets present", via(), { home: { "assets.yaml": "providers: []\n" } }),
  c("assets link", via(), { ...later, links: { home: { "assets.yaml": "missing.yaml" } } }),
  c("assets under a file", via(), { ...later, files: { f: "" }, assetsEnv: "work/f/assets.yaml" }),
  c("assets directory is a file", via(), { ...later, files: { "../home/.config": "x" } }),
  c("ledger link", via(), {
    retroLock: true,
    deferReason: "not a regular file",
    ...later,
    home: { "real.jsonl": BOUND },
    links: { home: { "ledger.jsonl": "real.jsonl" } },
  }),
  c("ledger broken link", via(), {
    retroLock: true,
    deferReason: "not a regular file",
    ...later,
    links: { home: { "ledger.jsonl": "missing.jsonl" } },
  }),
  c("ledger link to a device", via(), {
    retroLock: true,
    deferReason: "not a regular file",
    ...later,
    links: { home: { "ledger.jsonl": "/dev/zero" } },
  }),
  c("ledger directory", via(), {
    retroLock: true,
    deferReason: "not a regular file",
    ...later,
    home: { "ledger.jsonl/x": "" },
  }),
  c("ledger FIFO", via(), {
    retroLock: true,
    deferReason: "not a regular file",
    ...later,
    emptyAssetsDir: true,
    prepare: (box) => void spawnSync("mkfifo", [join(box.adir, "ledger.jsonl")]),
  }),
  c("ledger without access", via(), {
    ...later,
    needsUser: true,
    ledger: BOUND,
    prepare: (box) => chmodSync(join(box.adir, "ledger.jsonl"), 0),
  }),
  c("ledger order file", via(), { ...later, ledger: BOUND, home: { "ledger.jsonl.order": "" } }),
  c("ledger usage file", via(), {
    ...later,
    ledger: BOUND,
    home: { "ledger.jsonl.usage.jsonl": "" },
  }),
  c("ledger archive", via(), {
    ledger: BOUND,
    home: { "ledger.jsonl.archive-0000000000000001": "" },
  }),
  c("ledger rollup", via(), {
    ...later,
    ledger: BOUND,
    home: { "ledger.jsonl.rollup-0000000000000001": "" },
  }),
  c("other ledger names", via(), { home: { "ledger.txt": "" } }),
  c("plans present", via(), { ...later, home: { "plans/p.md": "x" } }),
  c("WAL symlink with plain assets", via(), {
    retroLock: true,
    deferReason: "Python names an unsafe lock sidecar",
    ...later,
    home: { "assets.yaml": "providers: []\n" },
    links: { home: { "ledger.jsonl.retro.lock.sqlite-wal": "assets.yaml" } },
  }),
  c("SHM directory with plain assets", via(), {
    retroLock: true,
    deferReason: "Python names an unsafe lock sidecar",
    ...later,
    home: { "assets.yaml": "providers: []\n", "ledger.jsonl.retro.lock.sqlite-shm/x": "kept" },
  }),
  c("public journal with plain assets", via(), {
    retroLock: true,
    deferReason: "Python names an unsafe lock sidecar",
    ...later,
    umask: 0o022,
    home: { "assets.yaml": "providers: []\n", "ledger.jsonl.retro.lock.sqlite-journal": "kept" },
  }),
  c("lock link", via(), {
    ...later,
    links: { home: { "ledger.jsonl.retro.lock.sqlite": "elsewhere" } },
  }),
  c("lock directory", via(), { ...later, home: { "ledger.jsonl.retro.lock.sqlite/x": "" } }),
  c("lock FIFO", via(), {
    ...later,
    emptyAssetsDir: true,
    prepare: (box) => void spawnSync("mkfifo", [join(box.adir, "ledger.jsonl.retro.lock.sqlite")]),
  }),
  c("ledger directory is a link", via(), {
    ...later,
    emptyAssetsDir: true,
    prepare: (box) => {
      rmSync(box.adir, { recursive: true });
      mkdirSync(join(box.top, "other"));
      symlinkSync(join(box.top, "other"), box.adir);
    },
  }),
  c("git directory", via(), { ...later, files: { ".git/HEAD": "ref: refs/heads/main\n" } }),
  c("git link", via(), { ...later, links: { work: { ".git": "nowhere" } } }),
  c("checkout policy", via(), { ...later, files: { "AGENTS.md": "## Orchestration\n" } }),
  c("dotted policy", via(), { ...later, files: { ".agents/orchestration.md": "Retro: off\n" } }),
  c("bare repository", via(), { ...later, files: { HEAD: "ref: refs/heads/main\n" } }),
  c("git variable", via(), { ...later, env: { GIT_DIR: "/x" } }),
  c("engine variable", via(), { env: { AO_ENGINE: "node" } }),
  c("orchestration variable", via(), { ...later, env: { AGENT_ORCHESTRATION_HARNESS: "codex" } }),
  c(
    "TZ differs from the process",
    via("--now", "2026-12-21T11:00:00Z"),
    tracked(BOUND, { ...live, env: { TZ: "Asia/Tokyo" } }),
  ),
  c(
    "TZ differs and the clock is read",
    via(),
    tracked(BOUND, { ...live, ...later, env: { TZ: "Asia/Tokyo" } }),
  ),
  // Usage responses handled before retro state is read.
  ...[
    ["--landing-lane", "docs"],
    ["--dispatch", "i"],
    ["--file", "g"],
    ["--help"],
    ["--upstr", "x"],
    ["extra"],
    ["--claim", "-c"],
    ["--target-repo=a/b", "--rows", "1", "--issue", "x"],
    ["--release=1"],
  ].map((rest) => c(`usage ${rest.join(" ")}`, via(...rest), tracked(BOUND, live))),
  // flags and values this port does not decide
  ...[
    ["--ledger", "l.jsonl"],
    ["--repo-dir", "."],
    ["--plans-dir", "p"],
    ["--paths", "a"],
    ["--new-path", "a"],
    ["--deleted-path", "a"],
    ["--closed-issue", "#1"],
    ["--full"],
    ["--claim", "c2"],
    ["--upstream-issue", ""],
    ["--claim", ""],
    ["--claim", " c"],
    ["--claim", "é"],
    ["--now", "2026-12-21"],
    ["--now", "garbage"],
    ["--now", "2026-02-30T00:00:00Z"],
  ].map((rest, at) =>
    c(`unsupported ${at} ${rest.join(" ")}`, via(...rest), tracked(BOUND, { ...later, ...live })),
  ),
  c("a malformed --now is not read without a retro", via("--now", "garbage"), { ledger: "" }),
  c("a retro that started an hour ago needs the clock", via("--now", "garbage"), {
    ...later,
    ledger: BOUND,
    ...live,
  }),
  c("other command", ["history"], later),
  c("unknown command is not mine", ["nonsense"], later),
];

await register(cases);

await test("a flag value with a NUL byte defers", () => {
  const [box, twin] = [build({ name: "nul", args: [] }), build({ name: "nul", args: [] })];
  try {
    const argv = ["--repo", "r\0x", "--upstream", TRACKER, "--claim", "c"];
    const result = runRetroUpstream("retro-check", argv, {
      cwd: box.work,
      assetsPath: box.assets,
      env: box.env,
    });
    assert.equal(result.status, "defer");
    assert.deepEqual(snapshot(box.top), snapshot(twin.top));
  } finally {
    for (const item of [box, twin]) rmSync(item.top, { recursive: true, force: true });
  }
});

await test("no descriptor leaks over many mixed runs", () => {
  for (const spec of cases.filter((item) => item.needsUser !== true).slice(0, 90)) {
    const box = build(spec);
    try {
      const before = fdCount();
      const [command = "", ...argv] = spec.args;
      runRetroUpstream(command, argv, { cwd: box.work, assetsPath: box.assets, env: box.env });
      assert.equal(fdCount(), before, spec.name);
    } finally {
      unlock(box);
      rmSync(box.top, { recursive: true, force: true });
    }
  }
});

await test("the real clock decides a retro that started an hour ago", () => {
  const hour = new Date(Date.now() - 3_600_000).toISOString().split(".")[0] + "+00:00";
  const spec: Case = {
    name: "clock",
    args: via(),
    ...tracked(rows(start({ ts: hour }), filing()), live),
  };
  const [mine, real] = [build(spec), build(spec)];
  try {
    const result = runRetroUpstream("retro-check", spec.args.slice(1), {
      cwd: mine.work,
      assetsPath: mine.assets,
      env: mine.env,
    });
    const run = spawnSync(orch.file, [...orch.lead, ...spec.args], {
      cwd: real.work,
      env: real.env,
      encoding: "utf8",
      timeout: PROCESS_HANG_TIMEOUT_MS,
    });
    assert.deepEqual(result, {
      status: "handled",
      exitCode: run.status,
      stdout: run.stdout,
      stderr: run.stderr,
    });
    assert.ok(run.stdout.includes("obtain owner approval"));
    assert.deepEqual(snapshot(mine.top), snapshot(real.top));
  } finally {
    for (const box of [mine, real]) rmSync(box.top, { recursive: true, force: true });
  }
});
