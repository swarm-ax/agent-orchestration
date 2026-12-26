// #617 CRA-5 (#2078 R1 counterexamples): cap flag separation, strict UTF-8 assets decode,
// single git-remote listing after stripping global options, and assets validation before rev-parse.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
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

const TEMP = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "ao-cra5-r1-")));
after(() => rmSync(TEMP, { recursive: true, force: true }));

function gitSubcommand(line: string): string {
  const parts = line.trim().split(" ");
  let i = 0;
  while (i < parts.length) {
    const p = parts[i] ?? "";
    if (p === "-c" || p === "-C") i += 2;
    else if (p.startsWith("--no-") || p.startsWith("--git-dir=") || p.startsWith("--work-tree="))
      i += 1;
    else return parts.slice(i).join(" ");
  }
  return "";
}

function makeRepo(): string {
  const cwd = join(TEMP, "repo");
  if (existsSync(cwd)) return cwd;
  mkdirSync(cwd, { recursive: true });
  const git = (...args: string[]) => {
    const res = spawnSync("git", args, { cwd, env: COMMIT_ENV, encoding: "utf8" });
    assert.equal(res.status, 0, res.stderr);
  };
  git("init", "-b", "main");
  git("remote", "add", "origin", "https://github.com/acme/widget.git");
  writeFileSync(join(cwd, "AGENTS.md"), "## Orchestration\n- Repo-name: widget\n");
  writeFileSync(join(cwd, "a.txt"), "1\n");
  git("add", ".");
  git("commit", "-m", "base");
  return cwd;
}

let seq = 0;
function makeBox(assetsSetup?: (path: string) => string | void) {
  const box = join(TEMP, `box-${seq++}`);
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
  const defaultAssets = join(cfg, "assets.yaml");
  const assets = assetsSetup?.(defaultAssets) ?? defaultAssets;
  if (assets === defaultAssets && !existsSync(assets) && assetsSetup === undefined) {
    writeFileSync(assets, "");
  }
  const [pyLedger, tsLedger] = [join(cfg, "py.jsonl"), join(cfg, "ts.jsonl")];
  writeFileSync(pyLedger, "");
  writeFileSync(tsLedger, "");
  const env: Record<string, string> = {
    ...BASE_ENV,
    PATH: `${binDir}:${BASE_PATH}`,
    HOME: home,
    XDG_STATE_HOME: join(home, "state"),
    AGENT_ORCHESTRATION_ASSETS: assets,
    AO_HOST_ID: "host-cra5-r1",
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

void test("R1 F1: --cap on empty history (local) matches Python; forge --cap defers per pruning rule", () => {
  const cwd = makeRepo();
  {
    const { env, assets, pyLedger, tsLedger } = makeBox();
    const common = ["--ref", "PR-1", "--cap", "--repo-dir", cwd, "--now", NOW, "--assets", assets];
    const py = runPython(cwd, [...common, "--ledger", pyLedger], env);
    const cli = runReviewRoundCommand([...common, "--ledger", tsLedger], {
      cwd,
      env,
      home: env.HOME,
    });
    assert.equal(cli.status, "handled", `expected handled for PR-1, got ${JSON.stringify(cli)}`);
    assert.equal(cli.exitCode, py.rc);
    assert.equal(cli.stdout.replaceAll(tsLedger, "<L>"), py.stdout.replaceAll(pyLedger, "<L>"));
    assert.equal(readFileSync(tsLedger, "utf8"), readFileSync(pyLedger, "utf8"));
  }
  {
    const { env, assets, tsLedger, gitCalls } = makeBox();
    const cli = runReviewRoundCommand(
      [
        "--ref",
        "github.com/acme/widget#42",
        "--cap",
        "--repo-dir",
        cwd,
        "--now",
        NOW,
        "--assets",
        assets,
        "--ledger",
        tsLedger,
      ],
      { cwd, env, home: env.HOME },
    );
    assert.equal(cli.status, "defer");
    assert.deepEqual(gitCalls(), []);
  }
});

void test("R1 F2: Latin-1 invalid UTF-8 assets comment defers for both forge and local refs", () => {
  const cwd = makeRepo();
  for (const ref of ["github.com/acme/widget#42", "feat-x"]) {
    const { env, assets, pyLedger, tsLedger } = makeBox((p) => {
      writeFileSync(p, Buffer.from([0x23, 0x20, 0xe9, 0x0a]));
    });
    const common = [
      "--ref",
      ref,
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
    const py = runPython(cwd, [...common, "--ledger", pyLedger], env);
    assert.equal(py.rc, 1);
    assert.equal(readFileSync(pyLedger, "utf8"), "");
    const cli = runReviewRoundCommand([...common, "--ledger", tsLedger], {
      cwd,
      env,
      home: env.HOME,
    });
    assert.equal(cli.status, "defer", `expected defer on invalid UTF-8 assets for ${ref}`);
    assert.equal(readFileSync(tsLedger, "utf8"), "");
  }
});

void test("R1 F2: valid UTF-8 non-ASCII comment in assets still matches Python", () => {
  const cwd = makeRepo();
  const { env, assets, pyLedger, tsLedger } = makeBox((p) => {
    writeFileSync(p, "# caf\u00e9\n", "utf8");
  });
  const common = [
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
  const py = runPython(cwd, [...common, "--ledger", pyLedger], env);
  const cli = runReviewRoundCommand([...common, "--ledger", tsLedger], {
    cwd,
    env,
    home: env.HOME,
  });
  assert.equal(cli.status, "handled");
  assert.equal(cli.exitCode, py.rc);
  assert.equal(cli.stdout.replaceAll(tsLedger, "<L>"), py.stdout.replaceAll(pyLedger, "<L>"));
});

void test("R1 F3: forge round runs at most one git remote listing and one get-url after stripping options", () => {
  const cwd = makeRepo();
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
  assert.equal(cli.status, "handled");
  assert.equal(cli.exitCode, 0);
  const subs = gitCalls().map(gitSubcommand);
  const listings = subs.filter((s) => s === "remote");
  const getUrls = subs.filter((s) => s.startsWith("remote get-url "));
  assert.equal(listings.length, 1, `expected 1 git remote listing, got: ${gitCalls().join(" | ")}`);
  assert.equal(getUrls.length, 1, `expected 1 git remote get-url, got: ${gitCalls().join(" | ")}`);
});

void test("R1 F4: unusable assets without --repo-dir defer with zero git spawns (no rev-parse)", () => {
  const cwd = makeRepo();
  const cases: readonly (readonly [string, (p: string) => string | void])[] = [
    ["dir", (p) => void mkdirSync(p, { recursive: true })],
    ["mode000", (p) => (writeFileSync(p, ""), chmodSync(p, 0o000))],
    ["fifo", (p) => assert.equal(spawnSync("mkfifo", [p]).status, 0)],
    ["latin1", (p) => writeFileSync(p, Buffer.from([0x23, 0x20, 0xe9, 0x0a]))],
  ];
  for (const [label, setup] of cases) {
    const { env, assets, tsLedger, gitCalls } = makeBox(setup);
    const cli = runReviewRoundCommand(
      [
        "--ref",
        "feat-x",
        "--self",
        "--run-id",
        "r1",
        "--now",
        NOW,
        "--assets",
        assets,
        "--ledger",
        tsLedger,
      ],
      { cwd, env, home: env.HOME },
    );
    assert.equal(cli.status, "defer", `expected defer for ${label}, got ${JSON.stringify(cli)}`);
    assert.deepEqual(
      gitCalls(),
      [],
      `expected zero git spawns for ${label}, got ${gitCalls().join(" | ")}`,
    );
    assert.equal(readFileSync(tsLedger, "utf8"), "");
  }
});

void test("R1 F4: valid local ref with missing assets and no --repo-dir matches Python", () => {
  const cwd = makeRepo();
  const { env, assets, pyLedger, tsLedger } = makeBox((p) => join(p, "..", "missing.yaml"));
  const common = ["--ref", "feat-x", "--self", "--run-id", "r1", "--now", NOW, "--assets", assets];
  const py = runPython(cwd, [...common, "--ledger", pyLedger], env);
  const cli = runReviewRoundCommand([...common, "--ledger", tsLedger], {
    cwd,
    env,
    home: env.HOME,
  });
  assert.equal(cli.status, "handled");
  assert.equal(cli.exitCode, py.rc);
  assert.equal(cli.stdout.replaceAll(tsLedger, "<L>"), py.stdout.replaceAll(pyLedger, "<L>"));
});
