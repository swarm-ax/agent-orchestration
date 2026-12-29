import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";

import { cleanRef } from "../../projection/clean-ref.ts";
import { dispatchSliceB } from "../../slice-router/slice-b.ts";

// NP-1a R3 differential tests: legacy rows without ref_identity, 64-char truncated
// GitLab URL collisions, and custom-port forge remotes (e.g. :8443).
const root = resolve(import.meta.dirname, "../../../..");
const box = mkdtempSync(join(tmpdir(), "ao-scope-r3-"));
const home = join(box, "home");
mkdirSync(join(home, ".config/agent-orchestration"), { recursive: true });
after(() => rmSync(box, { recursive: true, force: true }));

const gitEnv = {
  PATH: process.env.PATH ?? "",
  HOME: home,
  AO_HOST_ID: "fixture",
  XDG_STATE_HOME: join(home, ".local/state"),
  LANG: "C.UTF-8",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_AUTHOR_DATE: "2026-12-01T00:00:00Z",
  GIT_COMMITTER_NAME: "fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_DATE: "2026-12-01T00:00:00Z",
};

type Fixture = { dir: string; base: string; head: string };

function makeRepo(name: string, remote: string): Fixture {
  const dir = join(box, name);
  mkdirSync(dir, { recursive: true });
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: dir, env: gitEnv, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main", "--template=");
  writeFileSync(join(dir, "a.txt"), "one\n");
  git("add", "-A");
  git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  writeFileSync(join(dir, "a.txt"), "one\ntwo\n");
  git("add", "-A");
  git("commit", "-qm", "head");
  const head = git("rev-parse", "HEAD");
  git("remote", "add", "origin", remote);
  return { dir, base, head };
}

const ghRepo = makeRepo("ghrepo", "https://github.com/org/ghrepo.git");
const longPath = "org/very-long-group-name/very-long-subgroup-name/long-repo-name";
const longGlRepo = makeRepo("long-repo-name", `https://gitlab.com/${longPath}.git`);
const portRepo = makeRepo("portrepo", "https://gitlab.example.com:8443/team/portrepo.git");

const DRIVER = String.raw`
import contextlib, io, json, os, sys, uuid
sys.path.insert(0, sys.argv[1])
sys.argv = ["orch.py"]
import orch
uuid.uuid4 = lambda: uuid.UUID(hex="0" * 32)
cases = json.load(sys.stdin)
out = []
orig = os.getcwd()
for case in cases:
    lp = case["ledger"]
    if case.get("seed") is not None:
        with open(lp, "w") as fh:
            fh.write(case["seed"])
    elif os.path.exists(lp):
        os.remove(lp)
    os.chdir(case["cwd"])
    stdout, stderr = io.StringIO(), io.StringIO()
    with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
        code = orch.main(case["argv"])
    row = open(lp).read() if os.path.exists(lp) else ""
    out.append([code, stdout.getvalue(), stderr.getvalue(), row])
os.chdir(orig)
json.dump(out, sys.stdout)
`;

function runPy(cases: { cwd: string; argv: string[]; ledger: string; seed?: string }[]) {
  const res = spawnSync(
    "python3",
    ["-c", DRIVER, join(root, "skills/agent-orchestration/scripts")],
    {
      input: JSON.stringify(cases),
      encoding: "utf8",
      env: { ...gitEnv, AO_ENGINE: "python", PYTHONDONTWRITEBYTECODE: "1", NO_COLOR: "1" },
    },
  );
  assert.equal(res.status, 0, res.stderr);
  return JSON.parse(res.stdout) as [number, string, string, string][];
}

function scopeArgs(repo: Fixture, ref: string, ledger: string): string[] {
  return [
    "scope",
    "--base",
    repo.base,
    "--head",
    repo.head,
    "--ref",
    ref,
    "--author",
    "claude:claude-opus-5-5@high",
    "--author-role",
    "implementer",
    "--now",
    "2026-12-01T00:00:00Z",
    "--ledger",
    ledger,
  ];
}

function runTs(cwd: string, argv: string[], allowPython = true) {
  const [, ...args] = argv;
  return dispatchSliceB("scope", args, {
    cwd,
    home,
    route: {
      assets: { preferences: { runtime: { engine: "ts" } } },
      env: allowPython ? gitEnv : { ...gitEnv, AO_ALLOW_PYTHON: "0" },
      nativeAvailable: true,
      nodeAvailable: true,
      allowPython,
    },
  });
}

void test("R3-F1 legacy receipt without ref_identity matches Python", () => {
  const legacy =
    JSON.stringify({
      event: "implementation",
      repo: "ghrepo",
      ref: "github.com/org/ghrepo#42",
      base: ghRepo.base,
      head: ghRepo.head,
      role: "implementer",
      provider: "claude",
      model: "claude-opus-5-5",
      effort: "high",
      family: "anthropic",
    }) + "\n";
  const cases = [
    {
      name: "legacy repeated via URL -> rc=1",
      ref: "https://github.com/org/ghrepo/pull/42",
      rc: 1,
    },
    { name: "legacy repeated via same ref -> rc=0", ref: "github.com/org/ghrepo#42", rc: 0 },
  ];
  const pyOut = runPy(
    cases.map((c, idx) => {
      const ledger = join(box, `py-f1-${idx}.jsonl`);
      return { cwd: ghRepo.dir, argv: scopeArgs(ghRepo, c.ref, ledger), ledger, seed: legacy };
    }),
  );
  for (const [idx, c] of cases.entries()) {
    const [expCode, expStdout, expStderr] = pyOut[idx] as [number, string, string, string];
    assert.equal(expCode, c.rc, c.name);
    const tsLedger = join(box, `ts-f1-${idx}.jsonl`);
    writeFileSync(tsLedger, legacy);
    const got = runTs(ghRepo.dir, scopeArgs(ghRepo, c.ref, tsLedger));
    assert.equal(got.status, "handled", c.name);
    assert.deepEqual(
      [got.exitCode, got.stdout, got.stderr],
      [expCode, expStdout, expStderr],
      c.name,
    );
    assert.equal(readFileSync(tsLedger, "utf8"), legacy, c.name);
  }
});

void test("R3-F2 64-char truncated GitLab URL collision stays separate (rc=0)", () => {
  const issueUrl = `https://gitlab.com/${longPath}/-/issues/7`;
  const mrUrl = `https://gitlab.com/${longPath}/-/merge_requests/7`;
  const key = cleanRef(issueUrl);
  assert.equal(key, cleanRef(mrUrl));
  const seed =
    JSON.stringify({
      event: "implementation",
      repo: "long-repo-name",
      ref: key,
      base: longGlRepo.base,
      head: longGlRepo.head,
      role: "implementer",
      provider: "claude",
      model: "claude-opus-5-5",
      effort: "high",
      family: "anthropic",
      ref_identity: {
        version: 1,
        authority: "gitlab.com",
        repo_path: longPath,
        kind: "issue",
        item_id: "7",
        proof: { fetch: `gitlab.com/${longPath}`, route: "issues" },
      },
    }) + "\n";
  const pyLedger = join(box, "py-f2.jsonl");
  const [expCode, expStdout, expStderr] = runPy([
    { cwd: longGlRepo.dir, argv: scopeArgs(longGlRepo, mrUrl, pyLedger), ledger: pyLedger, seed },
  ])[0] as [number, string, string, string];
  assert.equal(expCode, 0);
  const tsLedger = join(box, "ts-f2.jsonl");
  writeFileSync(tsLedger, seed);
  const got = runTs(longGlRepo.dir, scopeArgs(longGlRepo, mrUrl, tsLedger));
  assert.equal(got.status, "handled", JSON.stringify(got));
  assert.deepEqual([got.exitCode, got.stdout, got.stderr], [expCode, expStdout, expStderr]);
  assert.equal(readFileSync(tsLedger, "utf8").trim().split("\n").length, 2);
});

void test("R3-F3 custom port :8443 GitLab remote matches Python and allowPython: false", () => {
  const ref = "gitlab.example.com:8443/team/portrepo#7";
  const pyLedger = join(box, "py-f3.jsonl");
  const [expCode, expStdout, expStderr, expRow] = runPy([
    { cwd: portRepo.dir, argv: scopeArgs(portRepo, ref, pyLedger), ledger: pyLedger },
  ])[0] as [number, string, string, string];
  assert.equal(expCode, 0);
  const tsLedger = join(box, "ts-f3.jsonl");
  const got = runTs(portRepo.dir, scopeArgs(portRepo, ref, tsLedger), true);
  assert.equal(got.status, "handled", JSON.stringify(got));
  assert.deepEqual([got.exitCode, got.stdout, got.stderr], [expCode, expStdout, expStderr]);
  const expParsed = JSON.parse(expRow.trim()) as Record<string, unknown>;
  const gotParsed = JSON.parse(readFileSync(tsLedger, "utf8").trim()) as Record<string, unknown>;
  assert.deepEqual(
    { repo: gotParsed.repo, ref: gotParsed.ref, ref_identity: gotParsed.ref_identity },
    { repo: expParsed.repo, ref: expParsed.ref, ref_identity: expParsed.ref_identity },
  );
  const npLedger = join(box, "np-f3.jsonl");
  const np = runTs(portRepo.dir, scopeArgs(portRepo, ref, npLedger), false);
  assert.equal(np.status, "handled", JSON.stringify(np));
  assert.equal(np.exitCode, 0);
  assert.ok(existsSync(npLedger));
});
