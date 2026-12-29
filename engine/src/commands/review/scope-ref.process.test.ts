import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";

import { dispatchSliceB } from "../../slice-router/slice-b.ts";

// NP-1a differential tests for non-local `scope --ref` forms against Python orch.py
// and standalone (`allowPython: false`). Runs in a private temp dir only.
const root = resolve(import.meta.dirname, "../../../..");
const box = mkdtempSync(join(tmpdir(), "ao-scope-ref-"));
const home = join(box, "home");
const cfgDir = join(home, ".config/agent-orchestration");
mkdirSync(cfgDir, { recursive: true });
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

function makeRepo(name: string, remote?: string): Fixture {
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
  if (remote !== undefined) git("remote", "add", "origin", remote);
  return { dir, base, head };
}

const ghRepo = makeRepo("ghrepo", "https://github.com/org/ghrepo.git");
const noRemoteRepo = makeRepo("noremote");
const glRepo = makeRepo("glrepo", "https://gitlab.com/org/sub/glrepo.git");
const aliasAssets = join(box, "alias-assets.yaml");
writeFileSync(
  aliasAssets,
  "preferences:\n  ledger:\n    repo_aliases:\n      old-ghrepo: ghrepo\n",
);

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

function rowCore(text: string): Record<string, unknown> | null {
  const line = text.trim().split("\n").at(-1) ?? "";
  if (line === "") return null;
  const row = JSON.parse(line) as Record<string, unknown>;
  return {
    event: row.event,
    repo: row.repo,
    ref: row.ref,
    base: row.base,
    head: row.head,
    role: row.role,
    provider: row.provider,
    model: row.model,
    effort: row.effort,
    family: row.family,
    ref_identity: row.ref_identity,
  };
}

function scopeArgs(repo: Fixture, ref: string, ledger: string, extra: string[] = []): string[] {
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
    ...extra,
  ];
}

function runTs(cwd: string, argv: string[]) {
  const [, ...args] = argv;
  return dispatchSliceB("scope", args, {
    cwd,
    home,
    route: {
      assets: { preferences: { runtime: { engine: "ts" } } },
      env: gitEnv,
      nativeAvailable: true,
      nodeAvailable: true,
    },
  });
}

function runNoPython(cwd: string, argv: string[]) {
  const [, ...args] = argv;
  return dispatchSliceB("scope", args, {
    cwd,
    home,
    route: {
      assets: { preferences: { runtime: { engine: "ts" } } },
      env: { ...gitEnv, AO_ALLOW_PYTHON: "0" },
      nativeAvailable: true,
      nodeAvailable: true,
      allowPython: false,
    },
  });
}

const REF_CASES: { name: string; repo: Fixture; ref: string; extra?: string[] }[] = [
  { name: "hash number on gh repo", repo: ghRepo, ref: "#42" },
  { name: "hash number without remote", repo: noRemoteRepo, ref: "#42" },
  { name: "PR-N uppercase", repo: ghRepo, ref: "PR-42" },
  { name: "pr-N lowercase", repo: ghRepo, ref: "pr-42" },
  { name: "owner/repo#N with matching remote", repo: ghRepo, ref: "org/ghrepo#42" },
  { name: "owner/repo#N without remote", repo: noRemoteRepo, ref: "org/ghrepo#42" },
  {
    name: "github.com/owner/repo#N with matching remote",
    repo: ghRepo,
    ref: "github.com/org/ghrepo#42",
  },
  {
    name: "github.com/owner/repo#N without remote",
    repo: noRemoteRepo,
    ref: "github.com/org/ghrepo#42",
  },
  {
    name: "GitHub PR URL with matching remote",
    repo: ghRepo,
    ref: "https://github.com/org/ghrepo/pull/42",
  },
  {
    name: "GitHub issue URL with matching remote",
    repo: ghRepo,
    ref: "https://github.com/org/ghrepo/issues/42",
  },
  {
    name: "GitHub PR URL for another repo",
    repo: ghRepo,
    ref: "https://github.com/other/repo/pull/42",
  },
  {
    name: "GitHub PR URL without remote",
    repo: noRemoteRepo,
    ref: "https://github.com/org/ghrepo/pull/42",
  },
  {
    name: "GitLab MR URL with matching remote",
    repo: glRepo,
    ref: "https://gitlab.com/org/sub/glrepo/-/merge_requests/7",
  },
  {
    name: "GitHub PR URL with default :443 port",
    repo: ghRepo,
    ref: "https://github.com:443/org/ghrepo/pull/42",
  },
  {
    name: "GitHub PR URL with trailing .git",
    repo: ghRepo,
    ref: "https://github.com/org/ghrepo.git/pull/42",
  },
  {
    name: "GitHub PR URL with default :80 port",
    repo: ghRepo,
    ref: "http://github.com:80/org/ghrepo/pull/42",
  },
  {
    name: "repo alias assets with owner/repo#N",
    repo: ghRepo,
    ref: "org/ghrepo#99",
    extra: ["--assets", aliasAssets],
  },
];

void test("non-local scope --ref forms match Python differentially", () => {
  const pyInputs = REF_CASES.map((item, idx) => {
    const ledger = join(box, `py-ref-${idx}.jsonl`);
    return {
      cwd: item.repo.dir,
      argv: scopeArgs(item.repo, item.ref, ledger, item.extra),
      ledger,
    };
  });
  const pyOut = runPy(pyInputs);

  for (const [idx, item] of REF_CASES.entries()) {
    const [expCode, expStdout, expStderr, expRow] = pyOut[idx] as [number, string, string, string];
    const tsLedger = join(box, `ts-ref-${idx}.jsonl`);
    const argv = scopeArgs(item.repo, item.ref, tsLedger, item.extra);
    const got = runTs(item.repo.dir, argv);
    assert.equal(
      got.status,
      "handled",
      `${item.name}: expected handled, got ${JSON.stringify(got)}`,
    );
    assert.deepEqual(
      [got.exitCode, got.stdout, got.stderr],
      [expCode, expStdout, expStderr],
      item.name,
    );
    const actualRow = existsSync(tsLedger) ? readFileSync(tsLedger, "utf8") : "";
    assert.deepEqual(rowCore(actualRow), rowCore(expRow), `${item.name} ledger row`);
  }
});

void test("non-local scope --ref forms run natively under allowPython: false", () => {
  for (const [idx, item] of REF_CASES.entries()) {
    const ledger = join(box, `np-ref-${idx}.jsonl`);
    const argv = scopeArgs(item.repo, item.ref, ledger, item.extra);
    const got = runNoPython(item.repo.dir, argv);
    assert.equal(got.status, "handled", `${item.name}: ${JSON.stringify(got)}`);
    assert.equal(got.exitCode, 0, `${item.name}: ${got.stdout}${got.stderr}`);
    assert.equal(got.stderr, "", item.name);
    assert.ok(got.stdout.includes("implementation receipt:"), `${item.name}: ${got.stdout}`);
    assert.ok(existsSync(ledger), `${item.name}: expected ledger row`);
  }
});

void test("non-local scope repeat, author conflict, and cross-repo hold (rc = 3)", () => {
  const ghRow =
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
      ref_identity: {
        version: 1,
        authority: "github.com",
        repo_path: "org/ghrepo",
        kind: "pr",
        item_id: "42",
        proof: { fetch: "github.com/org/ghrepo" },
      },
    }) + "\n";

  const otherRepoRow =
    JSON.stringify({
      event: "implementation",
      repo: "other",
      ref: "#42",
      base: ghRepo.base,
      head: ghRepo.head,
      role: "implementer",
      provider: "claude",
      model: "claude-opus-5-5",
      effort: "high",
      family: "anthropic",
      ref_identity: {
        version: 1,
        kind: "unverified",
        item_kind: "unknown",
        item_id: "42",
        claim: "",
      },
    }) + "\n";

  const scenarios = [
    {
      name: "repeat matching forge ref",
      ref: "github.com/org/ghrepo#42",
      seed: ghRow,
      extra: [] as string[],
      expectCode: 0,
    },
    {
      name: "conflict different effort on forge ref",
      ref: "github.com/org/ghrepo#42",
      seed: ghRow,
      extra: ["--author", "claude:claude-opus-5-5@low"],
      expectCode: 1,
    },
    {
      name: "cross-repo unprovable identity hold",
      ref: "#42",
      seed: otherRepoRow,
      extra: [] as string[],
      expectCode: 3,
    },
    {
      name: "F1a cross-spelling other repo org/ghrepo#42 vs URL",
      ref: "https://github.com/org/ghrepo/pull/42",
      seed:
        JSON.stringify({
          event: "implementation",
          repo: "other",
          ref: "org-ghrepo#42",
          base: ghRepo.base,
          head: ghRepo.head,
          role: "implementer",
          provider: "claude",
          model: "claude-opus-5-5",
          effort: "high",
          family: "anthropic",
          ref_identity: {
            version: 1,
            authority: "github.com",
            repo_path: "org/ghrepo",
            kind: "pr",
            item_id: "42",
            proof: { fetch: "github.com/org/ghrepo" },
          },
        }) + "\n",
      extra: [] as string[],
      expectCode: 3,
    },
    {
      name: "F1b cross-spelling same repo gh#42 diff effort vs URL",
      ref: "https://github.com/org/ghrepo/pull/42",
      seed:
        JSON.stringify({
          event: "implementation",
          repo: "ghrepo",
          ref: "github.com/org/ghrepo#42",
          base: ghRepo.base,
          head: ghRepo.head,
          role: "implementer",
          provider: "claude",
          model: "claude-opus-5-5",
          effort: "low",
          family: "anthropic",
          ref_identity: {
            version: 1,
            authority: "github.com",
            repo_path: "org/ghrepo",
            kind: "pr",
            item_id: "42",
            proof: { fetch: "github.com/org/ghrepo" },
          },
        }) + "\n",
      extra: [] as string[],
      expectCode: 1,
    },
    {
      name: "F4 aliased prior repo conflicts with rc=1",
      ref: "github.com/org/ghrepo#42",
      seed:
        JSON.stringify({
          event: "implementation",
          repo: "old-ghrepo",
          ref: "github.com/org/ghrepo#42",
          base: ghRepo.base,
          head: ghRepo.head,
          role: "implementer",
          provider: "claude",
          model: "claude-opus-5-5",
          effort: "high",
          family: "anthropic",
          ref_identity: {
            version: 1,
            authority: "github.com",
            repo_path: "org/ghrepo",
            kind: "pr",
            item_id: "42",
            proof: { fetch: "github.com/org/ghrepo" },
          },
        }) + "\n",
      extra: ["--assets", aliasAssets],
      expectCode: 1,
    },
    {
      name: "R2-F2 repeat via PR URL conflicts with advisory",
      ref: "https://github.com/org/ghrepo/pull/42",
      seed: ghRow,
      extra: [] as string[],
      expectCode: 1,
    },
    {
      name: "R2-F3 prior URL vs canonical ref diff effort prints canonical advisory",
      ref: "github.com/org/ghrepo#42",
      seed:
        JSON.stringify({
          event: "implementation",
          repo: "ghrepo",
          ref: "https:-github.com-org-ghrepo-pull-42",
          base: ghRepo.base,
          head: ghRepo.head,
          role: "implementer",
          provider: "claude",
          model: "claude-opus-5-5",
          effort: "low",
          family: "anthropic",
          ref_identity: {
            version: 1,
            authority: "github.com",
            repo_path: "org/ghrepo",
            kind: "pr",
            item_id: "42",
            proof: { fetch: "github.com/org/ghrepo", route: "pull" },
          },
        }) + "\n",
      extra: [] as string[],
      expectCode: 1,
    },
  ];

  const pyInputs = scenarios.map((sc, idx) => {
    const ledger = join(box, `py-hold-${idx}.jsonl`);
    const baseArgs = scopeArgs(ghRepo, sc.ref, ledger);
    const argv =
      sc.extra[0] === "--author"
        ? baseArgs.map((tok, i) => (baseArgs[i - 1] === "--author" ? (sc.extra[1] ?? tok) : tok))
        : [...baseArgs, ...sc.extra];
    return { cwd: ghRepo.dir, argv, ledger, seed: sc.seed };
  });
  const pyOut = runPy(pyInputs);

  for (const [idx, sc] of scenarios.entries()) {
    const [expCode, expStdout, expStderr] = pyOut[idx] as [number, string, string, string];
    assert.equal(expCode, sc.expectCode, `${sc.name} python rc`);
    const tsLedger = join(box, `ts-hold-${idx}.jsonl`);
    writeFileSync(tsLedger, sc.seed);
    const baseArgs = scopeArgs(ghRepo, sc.ref, tsLedger);
    const argv =
      sc.extra[0] === "--author"
        ? baseArgs.map((tok, i) => (baseArgs[i - 1] === "--author" ? (sc.extra[1] ?? tok) : tok))
        : [...baseArgs, ...sc.extra];
    const got = runTs(ghRepo.dir, argv);
    if (sc.expectCode === 3) {
      // Under allowPython: true we may defer to Python for exact hold wording OR match rc=3 directly.
      // Under allowPython: false we must return exitCode 3 without deferring.
      const np = runNoPython(ghRepo.dir, argv);
      assert.equal(np.status, "handled", `${sc.name} no-python: ${JSON.stringify(np)}`);
      assert.equal(np.exitCode, 3, `${sc.name} no-python rc: ${np.stdout}${np.stderr}`);
      assert.ok(np.stdout.includes("action: hold review;"), np.stdout);
      assert.equal(readFileSync(tsLedger, "utf8"), sc.seed);
      continue;
    }
    assert.equal(got.status, "handled", `${sc.name}: ${JSON.stringify(got)}`);
    assert.deepEqual(
      [got.exitCode, got.stdout, got.stderr],
      [expCode, expStdout, expStderr],
      sc.name,
    );
    assert.equal(readFileSync(tsLedger, "utf8"), sc.seed);
  }
});

void test("F5 malformed, credentialed, bracketed, and spaced URLs defer without leaking secrets", () => {
  for (const ref of [
    "https://u:pass@github.com/org/ghrepo/pull/42",
    "https://[github.com/org/ghrepo/pull/42",
    "https://github.com/org/ghrepo/pull/42 extra",
    "https://github.com/org/ghrepo/pull/42?token=secret",
  ]) {
    const ledger = join(box, "f5-never.jsonl");
    const got = runTs(ghRepo.dir, scopeArgs(ghRepo, ref, ledger));
    assert.equal(got.status, "defer", ref);
    for (const secret of ["pass", "secret"]) assert.ok(!JSON.stringify(got).includes(secret));
    assert.equal(existsSync(ledger), false);
  }
});

void test("R2-F1 GitLab issues/7 and merge_requests/7 are separate receipts (rc=0)", () => {
  const seed =
    JSON.stringify({
      event: "implementation",
      repo: "glrepo",
      ref: "https:-gitlab.com-org-sub-glrepo---issues-7",
      base: glRepo.base,
      head: glRepo.head,
      role: "implementer",
      provider: "claude",
      model: "claude-opus-5-5",
      effort: "high",
      family: "anthropic",
      ref_identity: {
        version: 1,
        authority: "gitlab.com",
        repo_path: "org/sub/glrepo",
        kind: "issue",
        item_id: "7",
        proof: { fetch: "gitlab.com/org/sub/glrepo", route: "issues" },
      },
    }) + "\n";
  const mrRef = "https://gitlab.com/org/sub/glrepo/-/merge_requests/7";
  const pyLedger = join(box, "py-r2f1.jsonl");
  const [expCode, expStdout, expStderr] = runPy([
    { cwd: glRepo.dir, argv: scopeArgs(glRepo, mrRef, pyLedger), ledger: pyLedger, seed },
  ])[0] as [number, string, string, string];
  assert.equal(expCode, 0);
  const tsLedger = join(box, "ts-r2f1.jsonl");
  writeFileSync(tsLedger, seed);
  const got = runTs(glRepo.dir, scopeArgs(glRepo, mrRef, tsLedger));
  assert.equal(got.status, "handled", JSON.stringify(got));
  assert.deepEqual([got.exitCode, got.stdout, got.stderr], [expCode, expStdout, expStderr]);
  assert.equal(readFileSync(tsLedger, "utf8").trim().split("\n").length, 2);
});
