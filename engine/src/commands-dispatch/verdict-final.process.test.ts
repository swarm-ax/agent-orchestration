import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getBuiltinModule } from "node:process";
import test from "node:test";

import { guardDefer } from "../../tooling/parity/write-guard.ts";
import { cleanRef } from "../projection/clean-ref.ts";
import { runDispatchCheck } from "./entry.ts";
import {
  flags,
  identity,
  lines,
  NOW,
  receipt,
  ref,
  root,
  round,
  rounds,
  runCases,
  sandbox,
  type Case,
  type Checkout,
  type Fields,
} from "./verdict-harness.process.test.ts";

const ONCE = '- Review-options: {"post_cap_fix_review": "once"}\n';
const WITH_ONCE = `## Orchestration\n\n- Repo-name: r\n${ONCE}`;

/** A pull request: `base` on the default branch Python finds without asking the remote, `head` on
 * top of it. */
function pull({ commit, git }: Checkout, policy?: string): { base: string; head: string } {
  if (policy !== undefined) commit("AGENTS.md", policy);
  commit("note.txt", "x");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  const base = git("rev-parse", "HEAD");
  commit("note.txt", "y");
  return { base, head: git("rev-parse", "HEAD") };
}

/** The commits `pull` makes, which fixed dates and authors make the same in every sandbox. */
function shasOf(built: (repo: Checkout) => { base: string; head: string } = pull): {
  base: string;
  head: string;
} {
  const folder = mkdtempSync("/tmp/dispatch-final-");
  const env = {
    PATH: process.env.PATH,
    HOME: folder,
    GIT_AUTHOR_DATE: NOW,
    GIT_COMMITTER_DATE: NOW,
  };
  const git = (...args: string[]): string => {
    const author = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
    return spawnSync("git", ["-C", folder, ...author, ...args], {
      env,
      encoding: "utf8",
    }).stdout.trim();
  };
  git("init", "-q");
  const commit = (file: string, text: string): void => {
    writeFileSync(join(folder, file), text);
    git("add", file);
    git("commit", "-qm", "policy", "--allow-empty");
  };
  try {
    return built({ work: folder, git, commit });
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

const EMPTY_VERSION = "## Orchestration\n\n- Repo-name: r\n- Skill-version:\n";
const CLEAN = "## Orchestration\n\n- Repo-name: r\n";
/** `pull`, with a head that commits a clean policy over the one of the base. */
function cleanHead(repo: Checkout, policy: string): { base: string; head: string } {
  const { base } = pull(repo, policy);
  repo.commit("AGENTS.md", CLEAN);
  return { base, head: repo.git("rev-parse", "HEAD") };
}
const emptied = (repo: Checkout) => cleanHead(repo, EMPTY_VERSION);

const range = shasOf();
const { base, head } = range;
const onced = shasOf((repo) => pull(repo, WITH_ONCE));
const emptiedShas = shasOf(emptied);

const cap = (over: Fields = {}): Fields => ({
  event: "review-cap",
  repo: "r",
  ref: cleanRef(ref),
  decision: "final-review",
  ts: "2026-03-02T10:00:00+00:00",
  base,
  head,
  cycle: "c".repeat(32),
  ref_identity: identity,
  host_id: "h",
  skill_version: "1.0.0",
  idempotency_key: "1".repeat(32),
  ...over,
});
const at = (pinned: { base: string; head: string }): string[] =>
  final({ "--base": pinned.base, "--head": pinned.head });
const ledger = (decision: Fields = cap(), receiptOver: Fields = {}): string =>
  lines(receipt({ ...range, review_families: ["claude"], ...receiptOver }), ...rounds(3), decision);
const final = (over: Record<string, string | null> = {}): string[] => [
  ...flags({ "--base": base, "--head": head, ...over }),
  "--final-review",
];
const fetched = (repo: Checkout): void => {
  pull(repo);
};
const made = (spec: Case): Case => ({ prepare: fetched, ledger: ledger(), args: final(), ...spec });
const held = (name: string, spec: Partial<Case> = {}): Case =>
  made({ name, defers: true, ...spec });

const observed = (withRunFlag: boolean): Case => {
  const args = final({
    "--provider": null,
    "--model": null,
    "--effort": null,
    "--service-tier": null,
    "--harness": "t3",
    "--worker-run": withRunFlag ? "run-1" : null,
  });
  return made({
    name: `final review with observed T3 launch (${withRunFlag ? "explicit" : "inferred"} run)`,
    args: [...args, "--repo-dir", ".", "--observed", "observed.json"],
    prepare(repo) {
      fetched(repo);
      writeFileSync(
        join(repo.work, "observed.json"),
        JSON.stringify({
          structuredContent: {
            childRunId: withRunFlag ? "run-1" : "observed-run",
            childThreadId: "observed-worker",
            modelSelection: {
              providerInstanceId: "claude",
              model: "claude-opus-5-5",
              options: [
                { id: "effort", value: "high" },
                { id: "fastMode", value: false },
              ],
            },
          },
        }),
      );
    },
  });
};

const cases: Case[] = [
  observed(true),
  observed(false),
  held("an inferred final review cannot skip the cap decision", {
    ledger: lines(receipt(range)),
    args: final().filter((arg) => arg !== "--final-review"),
    refused: true,
  }),
  held("an inferred final review with another range needs Python's Git resolution", {
    args: final({ "--head": "b".repeat(40) }).filter((arg) => arg !== "--final-review"),
    refused: true,
  }),
  made({ name: "a final review" }),
  made({ name: "with its repository", args: [...final(), "--repo-dir", "."] }),
  made({
    name: "from a directory of the checkout",
    args: [...final(), "--repo-dir", ".."],
    cwd: "sub",
  }),
  made({ name: "from outside the checkout", args: [...final(), "--repo-dir", "work"], cwd: ".." }),
  made({ name: "a named harness", args: [...final(), "--harness", "codex"] }),
  made({ name: "a turn not given", args: final({ "--worker-run": null }) }),
  made({ name: "a decision without a cycle", ledger: ledger(cap({ cycle: undefined })) }),
  made({
    name: "another repository's round under the number",
    ledger: lines(
      receipt(range),
      ...rounds(3),
      round({ repo: "s", ref: "PR-12", ref_identity: undefined }),
      cap(),
    ),
  }),
  made({
    name: "a foreign name declared only on an unrelated branch",
    ledger: lines(
      receipt(range),
      ...rounds(3),
      round({ repo: "s", ref: "PR-12", ref_identity: undefined }),
      cap(),
    ),
    prepare(repo) {
      fetched(repo);
      const current = repo.git("branch", "--show-current");
      repo.git("checkout", "-b", "unrelated");
      repo.commit("AGENTS.md", "## Orchestration\n\n- Repo-name: s\n");
      repo.git("checkout", current);
    },
  }),
  made({ name: "a never preference", files: { "assets.yaml": preferred("never") } }),
  held("an empty preference", { files: { "assets.yaml": preferred("null") } }),
  held("the once preference", { files: { "assets.yaml": preferred("once") } }),
  held("a once policy not committed", {
    policy: 'Review-options: {"post_cap_fix_review": "once"}',
  }),
  held("a once policy of the target", {
    prepare: (repo) => void pull(repo, WITH_ONCE),
    ledger: ledger(cap(onced), onced),
    args: at(onced),
    refused: true,
  }),
  held("a once target with a clean checkout", {
    prepare(repo) {
      pull(repo, WITH_ONCE);
      writeFileSync(join(repo.work, "AGENTS.md"), "## Orchestration\n\n- Repo-name: r\n");
    },
    ledger: ledger(cap(onced), onced),
    args: at(onced),
    refused: true,
  }),
  held("an empty skill version of the target", {
    prepare: (repo) => void emptied(repo),
    ledger: ledger(cap(emptiedShas), emptiedShas),
    args: at(emptiedShas),
    refused: true,
  }),
  made({
    name: "a once policy of an old commit",
    prepare: (repo) => {
      repo.commit("AGENTS.md", WITH_ONCE);
      repo.commit("AGENTS.md", "## Orchestration\n\n- Repo-name: r\n");
      fetched(repo);
    },
  }),
  held("no default branch", { prepare: ({ commit }) => commit("note.txt", "x") }),
  held("no decision", { ledger: lines(receipt(range), ...rounds(3)), refused: true }),
  held("a close decision", {
    ledger: ledger(cap({ decision: "close-and-redesign" })),
    refused: true,
  }),
  held("a correction cycle", { ledger: ledger(cap({ cap_v1: 1 })), refused: true }),
  held("another pinned range", { ledger: ledger(cap({ head: "d".repeat(40) })), refused: true }),
  held("a bound slot", { ledger: ledger(cap({ worker_run: "run-9" })), refused: true }),
  held("another receipt range", { ledger: ledger(cap(), { head: "d".repeat(40) }), refused: true }),
  held("a receipt without range", { ledger: lines(receipt(), ...rounds(3), cap()) }),
  held("a round that used it", {
    ledger: lines(receipt(range), round({ ref: cleanRef(ref), cap_decision: "land" }), cap()),
  }),
  held("a turn a round used", { args: final({ "--worker-run": "run-00" }) }),
  held("a short SHA", { args: final({ "--head": head.slice(0, 12) }) }),
  held("a directory inside the checkout", { args: [...final(), "--repo-dir", "sub"], cwd: "." }),
  held("a directory that is not there", { args: [...final(), "--repo-dir", "gone"] }),
  held("an observation file", { args: [...final(), "--observed", "seen.json"] }),
];

function preferred(value: string): string {
  return `version: 1
preferences:
  pay_per_use: never
  approved_emergency: [codex:*]
  review:
    post_cap_fix_review: ${value}
providers:
  - id: claude
    models: [claude-opus-5-5]
`;
}

void test("dispatch-check final review against orch.py", () => runCases(cases));

void test("an observed final review inferred from the receipt writes Python's ledger bytes", (t) => {
  const dir = mkdtempSync("/tmp/dispatch-inferred-final-");
  try {
    const spec = observed(true);
    const args = (spec.args ?? []).filter((arg) => arg !== "--final-review");
    const [native, oracle] = ["native", "oracle"].map((name) => {
      const path = join(dir, name);
      mkdirSync(path);
      return sandbox(spec, path);
    });
    assert.ok(native !== undefined && oracle !== undefined);
    const script = join(root, "skills/agent-orchestration/scripts/orch.py");
    // Make the random ledger row keys reproducible, keeping each writer and its encoding intact.
    const python = [
      "import itertools, os, runpy, sys, uuid",
      "keys = itertools.count(32)",
      "uuid.uuid4 = lambda: uuid.UUID(int=next(keys))",
      "sys.argv.pop(0)",
      "sys.path.insert(0, os.path.dirname(sys.argv[0]))",
      "runpy.run_path(sys.argv[0], run_name='__main__')",
    ].join("\n");
    const expected = spawnSync("python3", ["-c", python, script, "dispatch-check", ...args], {
      cwd: oracle.cwd,
      env: oracle.env,
      encoding: "utf8",
      timeout: 30_000,
    });
    assert.equal(expected.status, 0, expected.stdout + expected.stderr);
    const crypto = getBuiltinModule("node:crypto");
    const module = getBuiltinModule("node:module");
    let key = 32;
    const random = t.mock.method(
      crypto,
      "randomUUID",
      () => `00000000-0000-0000-0000-${(key++).toString(16).padStart(12, "0")}`,
    );
    module.syncBuiltinESMExports();
    try {
      const actual = runDispatchCheck(args, {
        cwd: native.cwd,
        repoRoot: native.work,
        assetsPath: native.env.AGENT_ORCHESTRATION_ASSETS,
        env: native.env,
      });
      assert.deepEqual(actual, {
        status: "handled",
        exitCode: expected.status,
        stdout: expected.stdout,
        stderr: expected.stderr,
      });
      assert.deepEqual(
        readFileSync(join(native.home, "ledger.jsonl")),
        readFileSync(join(oracle.home, "ledger.jsonl")),
      );
    } finally {
      random.mock.restore();
      module.syncBuiltinESMExports();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const target of ["refs/heads/master", "refs/remotes/origin/\u0085"])
  void test(`a default symref ${JSON.stringify(target)} defers to the remote policy`, () => {
    const dir = mkdtempSync("/tmp/dispatch-remote-");
    try {
      const redirect = "## Orchestration\n\n- Repo-name: r\n";
      const pinned = shasOf((repo) => pull(repo, redirect));
      const remote = join(dir, "remote.git");
      const transport = join(dir, "ssh.sh");
      writeFileSync(transport, `#!/bin/sh\nexec git-upload-pack '${remote}'\n`);
      const spec: Case = {
        name: "foreign symref",
        ledger: ledger(cap(pinned), pinned),
        remote: "git@github.com:o/r.git",
        env: { GIT_SSH_COMMAND: `sh ${transport}`, GIT_SSH_VARIANT: "ssh" },
        prepare: (repo) => {
          pull(repo, redirect);
          const writer = join(dir, "writer");
          repo.git("init", "--bare", remote);
          repo.git("clone", repo.work, writer);
          repo.git("-C", writer, "reset", "--hard", pinned.base);
          writeFileSync(join(writer, "AGENTS.md"), redirect + ONCE);
          repo.git("-C", writer, "add", "AGENTS.md");
          repo.git("-C", writer, "commit", "-qm", "remote policy");
          repo.git("-C", writer, "push", remote, "HEAD:refs/heads/master");
          repo.git("-C", remote, "symbolic-ref", "HEAD", "refs/heads/master");
          repo.git("fetch", remote, "HEAD");
          repo.git("symbolic-ref", "refs/remotes/origin/HEAD", target);
        },
      };
      mkdirSync(join(dir, "box"));
      const box = sandbox(spec, join(dir, "box"));
      const args = final({ "--base": pinned.base, "--head": pinned.head });
      const before = readFileSync(join(box.home, "ledger.jsonl"));
      const expected = box.python(args);
      assert.equal(expected.status, 3, expected.stdout + expected.stderr);
      assert.deepEqual(
        Buffer.from(expected.stdout),
        Buffer.from(
          `action: run git -C ${box.work} fetch --all, repair target Review-options and rerun ` +
            `orch.py land-check --repo ${box.work} --repo-name r --ref '${ref}' --risk high --head ${pinned.head}\n`,
        ),
      );
      assert.equal(expected.stderr, "");
      assert.deepEqual(readFileSync(join(box.home, "ledger.jsonl")), before);
      const state = box.state();
      const result = guardDefer(["dispatch-check", ...args], () =>
        runDispatchCheck(args, {
          cwd: box.cwd,
          repoRoot: box.work,
          assetsPath: box.env.AGENT_ORCHESTRATION_ASSETS,
          env: box.env,
        }),
      );
      assert.equal(result.status, "defer", JSON.stringify(result));
      assert.deepEqual(Object.keys(result).sort(), ["reason", "status"]);
      assert.deepEqual(readFileSync(join(box.home, "ledger.jsonl")), before);
      assert.deepEqual(box.state(), state);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
