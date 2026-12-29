// URL `--ref` differential parity for `scopeReceipt` (namespace.ts still defers URLs on CLI).
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";

import { spawnTextExec } from "../../core/entry.ts";
import { reviewGit } from "./refs.ts";
import { scopeReceipt } from "./scope-receipt.ts";

const scripts = resolve(import.meta.dirname, "../../../../skills/agent-orchestration/scripts");
const box = mkdtempSync(join(tmpdir(), "ao-scope-url-"));
after(() => rmSync(box, { recursive: true, force: true }));
const home = join(box, "home");
const repo = join(box, "widget");
mkdirSync(home);
mkdirSync(repo);
const env = {
  PATH: process.env.PATH ?? "",
  HOME: home,
  XDG_STATE_HOME: join(home, "state"),
  AO_HOST_ID: "fixture",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "f",
  GIT_AUTHOR_EMAIL: "f@example.invalid",
  GIT_COMMITTER_NAME: "f",
  GIT_COMMITTER_EMAIL: "f@example.invalid",
};
const git = (...args: string[]) =>
  execFileSync("git", args, { cwd: repo, env, encoding: "utf8" }).trim();
git("init", "-q", "-b", "main", "--template=");
git("commit", "-q", "--allow-empty", "-m", "base");
const base = git("rev-parse", "HEAD");
git("commit", "-q", "--allow-empty", "-m", "head");
const head = git("rev-parse", "HEAD");
git("remote", "add", "origin", "https://github.com/acme/widget.git");

const DRIVER = String.raw`
import contextlib, io, json, sys, uuid
sys.path.insert(0, sys.argv[1])
uuid.uuid4 = lambda: uuid.UUID(hex="0" * 32)
import orch
out = io.StringIO()
with contextlib.redirect_stdout(out):
    code = orch.main(json.loads(sys.argv[2]))
sys.stdout.write(json.dumps([code, out.getvalue()]))
`;

type Row = Record<string, unknown>;
const rows = (path: string): Row[] =>
  readFileSync(path, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Row);
const stable = (all: Row[]) => all.map((row) => ({ ...row, idempotency_key: undefined }));

function python(argv: readonly string[]): unknown {
  const py = spawnSync("python3", ["-c", DRIVER, scripts, JSON.stringify(["scope", ...argv])], {
    cwd: repo,
    env: { ...env, AO_ENGINE: "python" },
    encoding: "utf8",
  });
  assert.equal(py.status, 0, py.stderr);
  return JSON.parse(py.stdout) as unknown;
}

void test("URL refs in scopeReceipt match Python byte-for-byte with AO_ALLOW_PYTHON=0", () => {
  const noPy = { ...env, AO_ENGINE: "ts", AO_ALLOW_PYTHON: "0" };
  const gitPort = reviewGit(spawnTextExec, {
    cwd: repo,
    env: { ...noPy, GIT_OPTIONAL_LOCKS: "0" },
    keepEnv: ["GIT_*"],
  });
  let count = 0;
  for (const ref of [
    "https://github.com/acme/widget/pull/12",
    "https://github.com/acme/widget/issues/12",
    "https://github.com:443/acme/widget/pull/12/files#discussion",
    "https://forge.example:443/team/example/pull/7/files#discussion",
    "https://h/o/r",
  ]) {
    const path = join(box, `url-${String(count++)}.jsonl`);
    writeFileSync(path, "");
    const result = scopeReceipt(
      {
        ref,
        head,
        assets: null,
        catalog: null,
        ledger: path,
        author: "claude:claude-opus-5-5@high",
        author_role: "implementer",
        now: "2026-12-01T00:00:00Z",
        full: false,
      },
      { cwd: repo, env: noPy },
      repo,
      gitPort,
      { base, head },
      ["action: ok"],
    );
    assert.equal(result.status, "handled", `${ref}: ${JSON.stringify(result)}`);
    const written = rows(path);
    writeFileSync(path, "");
    const py = python([
      "--base",
      base,
      "--head",
      head,
      "--ref",
      ref,
      "--ledger",
      path,
      "--now",
      "2026-12-01T00:00:00Z",
      "--author-role",
      "implementer",
      "--author",
      "claude:claude-opus-5-5@high",
    ]);
    assert.deepEqual([result.exitCode, result.stdout], py, ref);
    assert.deepEqual(stable(written), stable(rows(path)), ref);
  }
});
