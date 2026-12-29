// Differential harness for `scope --ref`: real Python against the engine with no Python to fall
// back on.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after } from "node:test";

import { runNodePorted } from "../../slice-router/wire-node.ts";

const root = resolve(import.meta.dirname, "../../../..");
export const box = mkdtempSync(join(tmpdir(), "ao-scope-ref-"));
const home = join(box, "home");
mkdirSync(join(home, ".config/agent-orchestration"), { recursive: true });
after(() => rmSync(box, { recursive: true, force: true }));

export const gitEnv = {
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

export type Repo = { dir: string; base: string; head: string };

export function makeRepo(name: string, remote: string, first = "one"): Repo {
  const dir = join(box, name);
  mkdirSync(dir, { recursive: true });
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: dir, env: gitEnv, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main", "--template=");
  writeFileSync(join(dir, "a.txt"), `${first}\n`);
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

export type Case = {
  name: string;
  repo: Repo;
  prior?: { repo: Repo; ref: string } | undefined;
  /** Further receipts written after `prior`. */
  later?: string[] | undefined;
  /** The engine refuses with this reason and leaves the answer to Python, which exits 0 or 1. */
  defers?: { reason: string; python: number; repeat?: boolean } | undefined;
  seed?: string | undefined;
  ref: string;
  author: string;
  extra?: string[] | undefined;
};

export const HIGH = "claude:claude-opus-5-5@high";
export const LOW = "claude:claude-opus-5-5@low";

export function scopeArgv(
  repo: Repo,
  ref: string,
  author: string,
  ledger: string,
  extra: string[] = [],
): string[] {
  return [
    "scope",
    "--base",
    repo.base,
    "--head",
    repo.head,
    "--ref",
    ref,
    "--author",
    author,
    "--author-role",
    "implementer",
    "--ledger",
    ledger,
    "--now",
    "2026-12-01T00:00:00Z",
    ...extra,
  ];
}

export function legacyRow(ref: string, at: Repo, repo = "ghrepo", identity?: object): string {
  return (
    JSON.stringify({
      event: "implementation",
      repo,
      ref,
      base: at.base,
      head: at.head,
      role: "implementer",
      provider: "claude",
      model: "claude-opus-5-5",
      effort: "high",
      family: "anthropic",
      ts: "2026-11-30T00:00:00+00:00",
      ...(identity === undefined ? {} : { ref_identity: identity }),
    }) + "\n"
  );
}

const DRIVER = String.raw`
import contextlib, io, json, os, shutil, sys
sys.path.insert(0, sys.argv[1])
sys.argv = ["orch.py"]
import orch
out = []
for case in json.load(sys.stdin):
    ledger = case["ledger"]
    def run(argv, cwd):
        os.chdir(cwd)
        stdout, stderr = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
            try:
                code = orch.main(argv)
            except SystemExit as exc:
                code = exc.code if isinstance(exc.code, int) else 1
        return [code, stdout.getvalue(), stderr.getvalue()]
    if case["seed"] is not None:
        with open(ledger, "w") as fh:
            fh.write(case["seed"])
    for prior in case["priors"]:
        first = run(prior["argv"], prior["cwd"])
        assert first[0] == 0, (prior, first)
    if os.path.exists(ledger):
        shutil.copyfile(ledger, ledger + ".before")
    out.append(run(case["argv"], case["cwd"]))
    if os.path.exists(ledger):
        os.replace(ledger, ledger + ".python")
json.dump(out, sys.stdout)
`;

type Result = [number | undefined, string, string];

function rows(path: string): Record<string, unknown>[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => {
      const row = JSON.parse(line) as Record<string, unknown>;
      // A random key per write; every other field, and the field order, must match.
      if ("idempotency_key" in row) row.idempotency_key = "key";
      return row;
    });
}

export async function engine(argv: string[], cwd: string): Promise<Result> {
  let stdout = "";
  let stderr = "";
  const code = await runNodePorted(argv, {
    allowPython: false,
    defaultEngine: "ts",
    env: gitEnv,
    cwd,
    stdout: (text) => (stdout += text),
    stderr: (text) => (stderr += text),
  });
  return [code, stdout, stderr];
}

/** Runs each case in Python and in the engine and lists those that differ. */
export async function differential(cases: readonly Case[]): Promise<void> {
  const jobs = cases.map((item, index) => {
    const ledger = join(box, `case-${index}.jsonl`);
    const { prior } = item;
    const refs = prior === undefined ? [] : [prior.ref, ...(item.later ?? [])];
    return {
      ledger,
      seed: item.seed ?? null,
      priors: refs.map((ref) => ({
        cwd: prior?.repo.dir,
        argv: scopeArgv(prior?.repo ?? item.repo, ref, HIGH, ledger),
      })),
      cwd: item.repo.dir,
      argv: scopeArgv(item.repo, item.ref, item.author, ledger, item.extra),
    };
  });
  const py = spawnSync(
    "python3",
    ["-c", DRIVER, join(root, "skills/agent-orchestration/scripts")],
    {
      input: JSON.stringify(jobs),
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      env: { ...gitEnv, AO_ENGINE: "python", PYTHONDONTWRITEBYTECODE: "1" },
    },
  );
  assert.equal(py.status, 0, py.stderr);
  const oracle = JSON.parse(py.stdout) as Result[];
  const diverged: string[] = [];
  for (const [index, job] of jobs.entries()) {
    if (existsSync(`${job.ledger}.before`)) copyFileSync(`${job.ledger}.before`, job.ledger);
    const got = await engine(job.argv, job.cwd);
    const defers = cases[index]?.defers;
    try {
      if (defers === undefined) {
        assert.deepEqual(got, oracle[index]);
        assert.deepEqual(rows(job.ledger), rows(`${job.ledger}.python`));
      } else {
        // Refused without a write; Python, which a host that has it runs next, decides.
        assert.deepEqual(got, [1, "", `error: ${defers.reason}\n`]);
        assert.deepEqual(rows(job.ledger), rows(`${job.ledger}.before`));
        assert.equal(oracle[index]?.[0], defers.python);
        const added = defers.python === 0 && defers.repeat !== true ? 1 : 0;
        assert.equal(rows(`${job.ledger}.python`).length, rows(job.ledger).length + added);
      }
    } catch {
      diverged.push(
        `${cases[index]?.name}\n  engine ${JSON.stringify(got)}\n  python ${JSON.stringify(oracle[index])}`,
      );
    }
  }
  assert.equal(
    diverged.length,
    0,
    `${diverged.length}/${jobs.length}\n${diverged.slice(0, 80).join("\n")}`,
  );
}
