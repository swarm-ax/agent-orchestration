import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { after } from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../../tooling/process-timeout.fixture.ts";

const ROOT = realpathSync(new URL("../../../../", import.meta.url).pathname);
const SCRIPTS = join(ROOT, "skills/agent-orchestration/scripts");
export const NOW = "2026-12-26T10:00:00Z";
const BASE_PATH = process.env.PATH ?? "/usr/bin:/bin";
const BASE_ENV: Record<string, string> = {
  PATH: BASE_PATH,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  LC_ALL: "C.UTF-8",
};
export const COMMIT_ENV: Record<string, string> = {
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
import uuid
uuid.uuid4 = lambda: uuid.UUID("00000000-0000-4000-8000-000000000000")
req = json.loads(sys.stdin.read())
os.chdir(req["cwd"])
os.environ.update(req["env"])
out, err = io.StringIO(), io.StringIO()
with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
    try: rc = orch.main(req["argv"])
    except SystemExit as e: rc = e.code if isinstance(e.code, int) else 1
sys.stdout.write(json.dumps({"rc": rc, "stdout": out.getvalue(), "stderr": err.getvalue()}))
`;

export const TEMP = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "ao-cra5a-red-")));
after(() => rmSync(TEMP, { recursive: true, force: true }));

export function gitSubcommand(line: string): string {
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

let repoSeq = 0;
export function makeRepo(opts?: {
  noRemoteHead?: boolean;
  remote?: string;
  extraRemotes?: readonly [string, string][];
}): {
  cwd: string;
  base: string;
  head: string;
  git: (...args: string[]) => string;
} {
  const cwd = join(TEMP, `repo-${repoSeq++}`);
  mkdirSync(cwd, { recursive: true });
  const git = (...args: string[]) => {
    const res = spawnSync("git", args, { cwd, env: COMMIT_ENV, encoding: "utf8" });
    assert.equal(res.status, 0, res.stderr);
    return res.stdout.trim();
  };
  git("init", "-b", "main");
  git("remote", "add", "origin", opts?.remote ?? "https://github.com/acme/widget.git");
  for (const [n, u] of opts?.extraRemotes ?? []) git("remote", "add", n, u);
  writeFileSync(join(cwd, "AGENTS.md"), "## Orchestration\n- Repo-name: widget\n");
  writeFileSync(join(cwd, "a.txt"), "1\n");
  git("add", ".");
  git("commit", "-m", "base");
  const base = git("rev-parse", "HEAD");
  writeFileSync(join(cwd, "a.txt"), "2\n");
  git("add", ".");
  git("commit", "-m", "head");
  const head = git("rev-parse", "HEAD");
  if (opts?.noRemoteHead !== true) {
    git("update-ref", "refs/remotes/origin/main", base);
    git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  }
  return { cwd, base, head, git };
}

let boxSeq = 0;
export function makeBox(
  assetsBuf: string | Buffer = "",
  ledgerBuf: string | Buffer = "",
): {
  box: string;
  env: Record<string, string>;
  assets: string;
  pyLedger: string;
  tsLedger: string;
  gitCalls: () => string[];
} {
  const box = join(TEMP, `box-${boxSeq++}`);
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
    AO_HOST_ID: "host-cra5a",
    AO_LEDGER_INDEX: "0",
    AO_NO_DAEMON: "1",
    PYTHONDONTWRITEBYTECODE: "1",
  };
  const gitCalls = () =>
    readFileSync(logFile, "utf8")
      .split("\n")
      .filter((l) => l !== "");
  return { box, env, assets, pyLedger, tsLedger, gitCalls };
}

export function runPython(
  cwd: string,
  argv: readonly string[],
  env: Record<string, string>,
): { rc: number; stdout: string; stderr: string } {
  const py = spawnSync("python3", ["-B", "-c", PY_ORACLE], {
    input: JSON.stringify({ cwd, argv: ["review-round", ...argv], env }),
    encoding: "utf8",
    timeout: PROCESS_HANG_TIMEOUT_MS,
    env: { ...env, PATH: BASE_PATH },
  });
  assert.equal(py.status, 0, py.stderr);
  return JSON.parse(py.stdout) as { rc: number; stdout: string; stderr: string };
}

export const ALIAS_CANON = "preferences:\n  ledger:\n    repo_aliases:\n      widget: canon\n";

export function pinUuid(t: TestContext): void {
  const mock = t.mock.method(crypto, "randomUUID", () => "00000000-0000-4000-8000-000000000000");
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
  });
}

export { PROCESS_HANG_TIMEOUT_MS } from "../../../tooling/process-timeout.fixture.ts";
