// #617 CRA-5 (#2078 R2 counterexamples): pruning rule for non-plain forge refs, cross-project
// admission, strict remote listing bytes, double BOM, growing assets, and ordered prechecks.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";

import { runReviewRoundCommand } from "./review-round-cli.ts";

const ROOT = realpathSync(new URL("../../../../", import.meta.url).pathname);
const SCRIPTS = join(ROOT, "skills/agent-orchestration/scripts");
const NOW = "2026-12-25T10:00:00Z";
const BASE_PATH = process.env.PATH ?? "/usr/bin:/bin";
const BASE_ENV: Record<string, string> = {
  PATH: BASE_PATH,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  LC_ALL: "C.UTF-8",
};
const COMMIT_ENV: Record<string, string> = {
  ...BASE_ENV,
  GIT_AUTHOR_NAME: "T",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "T",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
};
const PY_ORACLE = `
import contextlib, io, json, os, sys
sys.path.insert(0, ${JSON.stringify(SCRIPTS)})
import orch
req = json.loads(sys.stdin.read())
os.chdir(req["cwd"])
os.environ.update(req["env"])
out, err = io.StringIO(), io.StringIO()
with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
    try: rc = orch.main(req["argv"])
    except SystemExit as e: rc = e.code if isinstance(e.code, int) else 1
sys.stdout.write(json.dumps({"rc": rc, "stdout": out.getvalue()}))
`;

const TEMP = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "ao-cra5-r2-")));
after(() => rmSync(TEMP, { recursive: true, force: true }));

let rSeq = 0;
function makeRepo(name?: string, remote = "https://github.com/acme/widget.git") {
  const cwd = join(TEMP, name ?? `repo-${rSeq++}`);
  if (existsSync(cwd)) return cwd;
  mkdirSync(cwd, { recursive: true });
  const git = (...args: string[]) => {
    const res = spawnSync("git", args, { cwd, env: COMMIT_ENV, encoding: "utf8" });
    assert.equal(res.status, 0, res.stderr);
    return res.stdout.trim();
  };
  git("init", "-b", "main");
  git("remote", "add", "origin", remote);
  writeFileSync(join(cwd, "AGENTS.md"), "## Orchestration\n- Repo-name: widget\n");
  writeFileSync(join(cwd, "a.txt"), "1\n");
  git("add", ".");
  git("commit", "-m", "base");
  const base = git("rev-parse", "HEAD");
  writeFileSync(join(cwd, "a.txt"), "2\n");
  git("add", ".");
  git("commit", "-m", "head");
  const head = git("rev-parse", "HEAD");
  return { cwd, base, head };
}

let bSeq = 0;
function makeBox(assetsBuf: string | Buffer = "", ledgerBuf: string | Buffer = "") {
  const box = join(TEMP, `box-${bSeq++}`);
  const home = join(box, "home");
  const cfg = join(home, ".config/agent-orchestration");
  const binDir = join(box, "spy-bin");
  const logFile = join(box, "git.log");
  mkdirSync(cfg, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  writeFileSync(logFile, "");
  const realGit = spawnSync("which", ["git"], { encoding: "utf8" }).stdout.trim();
  const wrapper = join(binDir, "git");
  writeFileSync(
    wrapper,
    `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(logFile)}\nexec ${JSON.stringify(realGit)} "$@"\n`,
  );
  chmodSync(wrapper, 0o755);
  const assets = join(cfg, "assets.yaml");
  const [pyLedger, tsLedger] = [join(cfg, "py.jsonl"), join(cfg, "ts.jsonl")];
  writeFileSync(assets, assetsBuf);
  writeFileSync(pyLedger, ledgerBuf);
  writeFileSync(tsLedger, ledgerBuf);
  const env: Record<string, string> = {
    ...BASE_ENV,
    PATH: `${binDir}:${BASE_PATH}`,
    HOME: home,
    XDG_STATE_HOME: join(home, "state"),
    AGENT_ORCHESTRATION_ASSETS: assets,
    AO_HOST_ID: "host-cra5-r2",
    AO_LEDGER_INDEX: "0",
    AO_NO_DAEMON: "1",
    PYTHONDONTWRITEBYTECODE: "1",
  };
  const gitCalls = () =>
    readFileSync(logFile, "utf8")
      .split("\n")
      .filter((l) => l !== "");
  return { env, assets, pyLedger, tsLedger, gitCalls };
}

function runPython(cwd: string, argv: readonly string[], env: Record<string, string>) {
  const py = spawnSync("python3", ["-B", "-c", PY_ORACLE], {
    input: JSON.stringify({ cwd, argv: ["review-round", ...argv], env }),
    encoding: "utf8",
    timeout: 30_000,
    env: { ...env, PATH: BASE_PATH },
  });
  assert.equal(py.status, 0, py.stderr);
  return JSON.parse(py.stdout) as { rc: number; stdout: string };
}

void test("R2 F1: cross-project forge ref is held or deferred; same-project control matches Python", () => {
  const { cwd } = makeRepo("repo-f1") as { cwd: string };
  const alias = "preferences:\n  ledger:\n    repo_aliases:\n      widget: canon\n";
  // Cross-project conflict
  {
    const { env, assets, pyLedger, tsLedger } = makeBox(alias);
    const seed = [
      "--ref",
      "github.com/acme/widget#42",
      "--repo",
      "other",
      "--self",
      "--run-id",
      "old",
      "--now",
      NOW,
      "--repo-dir",
      cwd,
      "--assets",
      assets,
    ];
    runPython(cwd, [...seed, "--ledger", pyLedger], env);
    runPython(cwd, [...seed, "--ledger", tsLedger], env);
    const before = readFileSync(tsLedger, "utf8");
    const repeat = [
      "--ref",
      "github.com/acme/widget#42",
      "--self",
      "--run-id",
      "r1",
      "--now",
      NOW,
      "--repo-dir",
      cwd,
      "--assets",
      assets,
    ];
    const py = runPython(cwd, [...repeat, "--ledger", pyLedger], env);
    assert.equal(py.rc, 3);
    const cli = runReviewRoundCommand([...repeat, "--ledger", tsLedger], {
      cwd,
      env,
      home: env.HOME,
    });
    assert.equal(
      cli.status,
      "defer",
      `expected defer on cross-project forge ref, got ${JSON.stringify(cli)}`,
    );
    assert.equal(readFileSync(tsLedger, "utf8"), before);
  }
  // Same-project control
  {
    const { env, assets, pyLedger, tsLedger } = makeBox(alias);
    const first = [
      "--ref",
      "github.com/acme/widget#42",
      "--self",
      "--run-id",
      "old",
      "--now",
      NOW,
      "--repo-dir",
      cwd,
      "--assets",
      assets,
    ];
    runPython(cwd, [...first, "--ledger", pyLedger], env);
    runPython(cwd, [...first, "--ledger", tsLedger], env);
    const second = [
      "--ref",
      "github.com/acme/widget#42",
      "--self",
      "--run-id",
      "r1",
      "--now",
      NOW,
      "--repo-dir",
      cwd,
      "--assets",
      assets,
    ];
    const py = runPython(cwd, [...second, "--ledger", pyLedger], env);
    const cli = runReviewRoundCommand([...second, "--ledger", tsLedger], {
      cwd,
      env,
      home: env.HOME,
    });
    assert.equal(cli.status, "handled");
    assert.equal(cli.exitCode, py.rc);
    assert.equal(cli.stdout.replaceAll(tsLedger, "<L>"), py.stdout.replaceAll(pyLedger, "<L>"));
  }
});

void test("R2 F2/F3/F4b: non-plain forge refs (--cap, --close-and-redesign, --resolves, --base/--head, --dirty) defer with 0 git spawns", () => {
  const { cwd, base, head } = makeRepo("repo-f23") as { cwd: string; base: string; head: string };
  const cases: readonly (readonly [string, readonly string[], string])[] = [
    ["cap", ["--cap"], ""],
    ["cap-once", ["--cap"], "preferences:\n  review:\n    post_cap_fix_review: once\n"],
    ["close-and-redesign", ["--cap", "--close-and-redesign"], ""],
    ["resolves", ["--self", "--run-id", "r2", "--resolves", "r1"], ""],
    [
      "ranged",
      ["--run-id", "r1", "--result", "clean", "--evidence", "ev", "--base", base, "--head", head],
      "",
    ],
    ["dirty", ["--self", "--run-id", "r1", "--dirty"], ""],
  ];
  for (const [label, extra, assetsTxt] of cases) {
    const { env, assets, tsLedger, gitCalls } = makeBox(assetsTxt);
    const cli = runReviewRoundCommand(
      [
        "--ref",
        "github.com/acme/widget#42",
        "--now",
        NOW,
        "--repo-dir",
        cwd,
        "--assets",
        assets,
        "--ledger",
        tsLedger,
        ...extra,
      ],
      { cwd, env, home: env.HOME },
    );
    assert.equal(cli.status, "defer", `expected defer for ${label}, got ${JSON.stringify(cli)}`);
    assert.deepEqual(
      gitCalls(),
      [],
      `expected 0 git spawns for ${label}, got ${gitCalls().join(" | ")}`,
    );
  }
});

void test("R2 F4a: local --dirty without --repo-dir defers with 0 git spawns", () => {
  const { cwd } = makeRepo("repo-f4a") as { cwd: string };
  const { env, assets, tsLedger, gitCalls } = makeBox();
  const cli = runReviewRoundCommand(
    [
      "--ref",
      "feat-x",
      "--self",
      "--run-id",
      "r1",
      "--dirty",
      "--assets",
      assets,
      "--ledger",
      tsLedger,
    ],
    { cwd, env, home: env.HOME },
  );
  assert.equal(cli.status, "defer");
  assert.deepEqual(gitCalls(), [], `expected 0 git spawns, got ${gitCalls().join(" | ")}`);
});

void test("R2 F4c: forge ref with invalid raw byte 0xE9 in ledger defers with 0 git spawns", () => {
  const { cwd } = makeRepo("repo-f4c") as { cwd: string };
  const badLedger = Buffer.concat([
    Buffer.from('{"x":"'),
    Buffer.from([0xe9]),
    Buffer.from('"}\n'),
  ]);
  const { env, assets, tsLedger, gitCalls } = makeBox("", badLedger);
  const cli = runReviewRoundCommand(
    [
      "--ref",
      "github.com/acme/widget#42",
      "--self",
      "--run-id",
      "r1",
      "--now",
      NOW,
      "--repo-dir",
      cwd,
      "--assets",
      assets,
      "--ledger",
      tsLedger,
    ],
    { cwd, env, home: env.HOME },
  );
  assert.equal(cli.status, "defer");
  assert.deepEqual(gitCalls(), [], `expected 0 git spawns, got ${gitCalls().join(" | ")}`);
});

void test("R2 F5: remote name with invalid raw byte 0xE9 defers without calling get-url; real UTF-8 U+FFFD works", () => {
  // Invalid byte 0xE9 in remote name
  {
    const { cwd } = makeRepo("repo-f5-bad") as { cwd: string };
    const cfgPath = join(cwd, ".git/config");
    appendFileSync(
      cfgPath,
      Buffer.concat([
        Buffer.from('[remote "origin'),
        Buffer.from([0xe9]),
        Buffer.from('"]\n\turl = https://github.com/acme/other.git\n'),
      ]),
    );
    const { env, assets, tsLedger, gitCalls } = makeBox();
    const cli = runReviewRoundCommand(
      [
        "--ref",
        "github.com/acme/widget#42",
        "--self",
        "--run-id",
        "r1",
        "--now",
        NOW,
        "--repo-dir",
        cwd,
        "--assets",
        assets,
        "--ledger",
        tsLedger,
      ],
      { cwd, env, home: env.HOME },
    );
    assert.equal(cli.status, "defer");
    assert.ok(
      gitCalls().every((l) => !l.includes("get-url")),
      `must not invoke get-url on lossy remote name: ${gitCalls().join(" | ")}`,
    );
  }
  // Valid UTF-8 U+FFFD (EF BF BD) in remote name
  {
    const { cwd } = makeRepo("repo-f5-fffd") as { cwd: string };
    const cfgPath = join(cwd, ".git/config");
    appendFileSync(
      cfgPath,
      Buffer.from('[remote "origin\ufffd"]\n\turl = https://github.com/acme/other.git\n', "utf8"),
    );
    const { env, assets, pyLedger, tsLedger } = makeBox();
    const argv = [
      "--ref",
      "github.com/acme/widget#42",
      "--self",
      "--run-id",
      "r1",
      "--now",
      NOW,
      "--repo-dir",
      cwd,
      "--assets",
      assets,
    ];
    const py = runPython(cwd, [...argv, "--ledger", pyLedger], env);
    const cli = runReviewRoundCommand([...argv, "--ledger", tsLedger], {
      cwd,
      env,
      home: env.HOME,
    });
    assert.equal(cli.status, "handled");
    assert.equal(cli.exitCode, py.rc);
    assert.equal(cli.stdout.replaceAll(tsLedger, "<L>"), py.stdout.replaceAll(pyLedger, "<L>"));
  }
});

void test("R2 F6: double UTF-8 BOM in assets keeps widget unaliased matching Python", () => {
  const { cwd } = makeRepo("repo-f6") as { cwd: string };
  const body = "preferences:\n  ledger:\n    repo_aliases:\n      widget: canon\n";
  for (const boms of ["\ufeff", "\ufeff\ufeff"]) {
    const { env, assets, pyLedger, tsLedger } = makeBox(Buffer.from(boms + body, "utf8"));
    const argv = [
      "--ref",
      "github.com/acme/widget#42",
      "--self",
      "--run-id",
      "r1",
      "--now",
      NOW,
      "--repo-dir",
      cwd,
      "--assets",
      assets,
    ];
    const py = runPython(cwd, [...argv, "--ledger", pyLedger], env);
    const cli = runReviewRoundCommand([...argv, "--ledger", tsLedger], {
      cwd,
      env,
      home: env.HOME,
    });
    assert.equal(cli.status, "handled");
    assert.equal(cli.exitCode, py.rc);
    const pyRow = JSON.parse(readFileSync(pyLedger, "utf8").trim()) as Record<string, unknown>;
    const tsRow = JSON.parse(readFileSync(tsLedger, "utf8").trim()) as Record<string, unknown>;
    assert.equal(tsRow.repo, pyRow.repo, `repo mismatch for ${boms.length} BOM(s)`);
  }
});

void test("R2 F7: growing assets file during read defers with 0 git spawns", () => {
  const { cwd } = makeRepo("repo-f7") as { cwd: string };
  const { env, assets, tsLedger, gitCalls } = makeBox("# initial\n");
  const script = `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    let grew = false;
    const origFstat = fs.fstatSync;
    fs.fstatSync = function (fd, ...rest) {
      const st = origFstat.call(this, fd, ...rest);
      if (!grew && st.isFile()) {
        grew = true;
        fs.appendFileSync(process.argv[3], "# appended\\n");
      }
      return st;
    };
    syncBuiltinESMExports();
    const { runReviewRoundCommand } = await import(${JSON.stringify(join(ROOT, "engine/src/commands/review/review-round-cli.ts"))});
    const out = runReviewRoundCommand(JSON.parse(process.argv[1]), { cwd: process.argv[2], env: process.env, home: process.env.HOME });
    console.log(JSON.stringify(out));
  `;
  const argv = [
    "--ref",
    "github.com/acme/widget#42",
    "--self",
    "--run-id",
    "r1",
    "--now",
    NOW,
    "--repo-dir",
    cwd,
    "--assets",
    assets,
    "--ledger",
    tsLedger,
  ];
  const res = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", script, JSON.stringify(argv), cwd, assets],
    { env, encoding: "utf8", timeout: 10_000 },
  );
  assert.equal(res.status, 0, res.stderr);
  const got = JSON.parse(res.stdout.trim()) as { status: string };
  assert.equal(got.status, "defer");
  assert.deepEqual(gitCalls(), [], `expected 0 git spawns, got ${gitCalls().join(" | ")}`);
});
