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
import { after, test } from "node:test";

import { runNodePorted } from "../../slice-router/wire-node.ts";

// Differential matrix for `scope --ref` forge spellings: prior receipt x next receipt x author,
// real Python against the engine with no Python to fall back on.
const root = resolve(import.meta.dirname, "../../../..");
const box = mkdtempSync(join(tmpdir(), "ao-scope-ref-"));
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

type Repo = { dir: string; base: string; head: string };

function makeRepo(name: string, remote: string): Repo {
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

const longPath = "org/very-long-group-name/very-long-subgroup-name/long-repo-name";
const github = makeRepo("ghrepo", "https://github.com/org/ghrepo.git");
const other = makeRepo("otherrepo", "https://github.com/org/otherrepo.git");
const gitlab = makeRepo("shortrepo", "https://gitlab.com/org/shortrepo.git");
const long = makeRepo("long-repo-name", `https://gitlab.com/${longPath}.git`);
const port = makeRepo("portrepo", "https://gitlab.example.com:8443/team/portrepo.git");

const aliases = join(box, "aliases.yaml");
writeFileSync(aliases, "preferences:\n  ledger:\n    repo_aliases:\n      old-ghrepo: ghrepo\n");

type Case = {
  name: string;
  repo: Repo;
  prior?: { repo: Repo; ref: string } | undefined;
  seed?: string | undefined;
  ref: string;
  author: string;
  extra?: string[] | undefined;
};

const HIGH = "claude:claude-opus-5-5@high";
const LOW = "claude:claude-opus-5-5@low";

function scopeArgv(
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

const cross = (repo: Repo, label: string, refs: readonly string[], nextRepo = repo): Case[] =>
  refs.flatMap((prior) =>
    refs.flatMap((ref) =>
      [HIGH, LOW].map((author) => ({
        name: `${label} ${prior} -> ${ref} ${author === HIGH ? "same" : "other"}`,
        repo: nextRepo,
        prior: { repo, ref: prior },
        ref,
        author,
      })),
    ),
  );

const gitlabUrl = (path: string, route: string) => `https://gitlab.com/${path}/-/${route}/7`;

const githubRefs = [
  "https://github.com/org/ghrepo/issues/42",
  "https://github.com/org/ghrepo/pull/42",
  "github.com/org/ghrepo#42",
  "org/ghrepo#42",
  "#42",
  "PR-42",
  "item-7",
];

const pairs: [Repo, string, string][] = [
  [github, "https://github.com:443/org/ghrepo/pull/42", "github.com/org/ghrepo#42"],
  [github, "http://github.com:80/org/ghrepo/pull/42", "org/ghrepo#42"],
  [github, "https://github.com/org/ghrepo.git/pull/42", "org/ghrepo#42"],
  [github, "org/ghrepo.git#42", "org/ghrepo#42"],
  [github, "https://github.com/Org/GhRepo/pull/42", "org/ghrepo#42"],
  [github, "https://github.com/other/x/pull/42", "org/ghrepo#42"],
  [github, "org/other#42", "org/other#42"],
  [github, "other/x#42", "#42"],
  [github, "org/x#43", "#42"],
  [github, "pr-42", "PR-42"],
];

function legacyRow(ref: string, repo = "ghrepo", identity?: object): string {
  return (
    JSON.stringify({
      event: "implementation",
      repo,
      ref,
      base: github.base,
      head: github.head,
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

const legacy: [string, string][] = [
  ["item-7", "item-7"],
  ["#42", "#42"],
  ["org/ghrepo#42", "org/ghrepo#42"],
  ["org-ghrepo#42", "org/ghrepo#42"],
  ["github.com/org/ghrepo#42", "org/ghrepo#42"],
  ["github.com/org/ghrepo#42", "github.com/org/ghrepo#42"],
  ["PR-42", "PR-42"],
  ["PR-42", "#42"],
  ["42", "#42"],
  ["https:-github.com-org-ghrepo-pull-42", "https://github.com/org/ghrepo/pull/42"],
  ["org/ghrepo#42", "https://github.com/org/ghrepo/pull/42"],
];

const verified = {
  version: 1,
  authority: "github.com",
  repo_path: "org/ghrepo",
  kind: "pr",
  item_id: "42",
  proof: { fetch: "github.com/org/ghrepo" },
};

const cases: Case[] = [
  ...cross(github, "github", githubRefs),
  ...cross(gitlab, "gitlab", [
    gitlabUrl("org/shortrepo", "issues"),
    gitlabUrl("org/shortrepo", "merge_requests"),
    "org/shortrepo#7",
    "gitlab.com/org/shortrepo#7",
    "#7",
  ]),
  ...cross(long, "long", [gitlabUrl(longPath, "issues"), gitlabUrl(longPath, "merge_requests")]),
  ...cross(port, "port", [
    "https://gitlab.example.com:8443/team/portrepo/-/merge_requests/7",
    "gitlab.example.com:8443/team/portrepo#7",
    "team/portrepo#7",
  ]),
  ...pairs.flatMap(([repo, prior, ref]) =>
    [HIGH, LOW].map((author) => ({
      name: `pair ${prior} -> ${ref}`,
      repo,
      prior: { repo, ref: prior },
      ref,
      author,
    })),
  ),
  ...legacy.flatMap(([stored, ref]) =>
    [HIGH, LOW].map((author) => ({
      name: `legacy ${stored} -> ${ref}`,
      repo: github,
      seed: legacyRow(stored),
      ref,
      author,
    })),
  ),
  ...["org/ghrepo#42", "github.com/org/ghrepo#42", "item-7"].map((ref) => ({
    name: `alias ${ref}`,
    repo: github,
    seed:
      ref === "item-7"
        ? legacyRow(ref, "old-ghrepo", {
            version: 1,
            kind: "local",
            namespace: "old-ghrepo",
            local_id: ref,
          })
        : legacyRow("org-ghrepo#42", "old-ghrepo", verified),
    ref,
    author: HIGH,
    extra: ["--assets", aliases],
  })),
  ...cross(
    github,
    "checkout",
    [
      "#42",
      "PR-42",
      "org/ghrepo#42",
      "https://github.com/org/ghrepo/pull/42",
      "item-7",
      "org/x#43",
      "#43",
    ],
    other,
  ),
  ...[
    "#42",
    "PR-42",
    "org/ghrepo#42",
    "org/nothing#3",
    "https://github.com/org/ghrepo/pull/42",
  ].map((ref) => ({ name: `empty ${ref}`, repo: other, ref, author: HIGH })),
];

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
    if case["prior"] is not None:
        first = run(case["prior"]["argv"], case["prior"]["cwd"])
        assert first[0] == 0, (case["prior"], first)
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

async function engine(argv: string[], cwd: string): Promise<Result> {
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

void test("scope --ref matrix matches Python without falling back to it", async () => {
  const jobs = cases.map((item, index) => {
    const ledger = join(box, `case-${index}.jsonl`);
    const { prior } = item;
    return {
      ledger,
      seed: item.seed ?? null,
      prior:
        prior === undefined
          ? null
          : { cwd: prior.repo.dir, argv: scopeArgv(prior.repo, prior.ref, HIGH, ledger) },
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
    try {
      assert.deepEqual(got, oracle[index]);
      assert.deepEqual(rows(job.ledger), rows(`${job.ledger}.python`));
    } catch {
      diverged.push(
        `${cases[index]?.name}\n  engine ${JSON.stringify(got)}\n  python ${JSON.stringify(oracle[index])}`,
      );
    }
  }
  assert.equal(
    diverged.length,
    0,
    `${diverged.length}/${jobs.length}\n${diverged.slice(0, 8).join("\n")}`,
  );
});

void test("scope --ref refuses credentialed and malformed URLs without echoing them", async () => {
  const secrets = ["hunter2", "s3cr3tvalue"];
  const refs = [
    "https://bot:hunter2@github.com/org/ghrepo/pull/42",
    "https://s3cr3tvalue@github.com/org/ghrepo/pull/42",
    "https://github.com/org/ghrepo/pull/42?access_token=s3cr3tvalue",
    "https://github.com/org/ghrepo/pull/42#access_token=s3cr3tvalue",
    "https://[github.com/org/ghrepo/pull/42?k=s3cr3tvalue",
    "https://github.com/org/ghrepo/pull/42 s3cr3tvalue",
    "https://github.com/org/ghrepo/pull/42\ns3cr3tvalue",
    "https://github.com:999999/org/ghrepo/pull/42",
    "https://github.com/org/../pull/42",
    "https:///pull/42",
  ];
  for (const [index, ref] of refs.entries()) {
    const ledger = join(box, `secret-${index}.jsonl`);
    const [code, stdout, stderr] = await engine(scopeArgv(github, ref, HIGH, ledger), github.dir);
    assert.equal(code, 1, ref);
    for (const secret of secrets) assert.ok(!`${stdout}${stderr}`.includes(secret), ref);
    assert.equal(existsSync(ledger), false, ref);
  }
});
