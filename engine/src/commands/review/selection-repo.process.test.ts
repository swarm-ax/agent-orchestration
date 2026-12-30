import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { runPython } from "./cra5a-fixtures.process.test.ts";
import { runReviewRoundCommand } from "./review-round-cli.ts";
import { BOUND, ledger, NOW, RECEIPT, SEL } from "./selection-harness.process.test.ts";

interface Case {
  readonly checkout?: string;
  readonly subdirectory?: string;
  readonly origin?: string;
  readonly policy?: string;
  readonly unreadablePolicy?: boolean;
  readonly explicit?: string;
  readonly boundRepo?: string;
  readonly receiptRepo?: string;
  readonly gitIndex?: boolean;
  readonly nonGit?: boolean;
  readonly assets?: string;
  readonly recordedRepo?: string;
  readonly comparePython?: boolean;
  readonly expected?: "refuse" | "defer" | "Repo-name needs Python";
}
function compareOracle(
  scenario: Case,
  result: ReturnType<typeof runReviewRoundCommand>,
  row: typeof BOUND,
  python: (ReturnType<typeof runPython> & { row: typeof BOUND }) | undefined,
): void {
  if (scenario.comparePython !== true) return;
  assert.ok(python !== undefined && result.status === "handled");
  assert.equal(result.exitCode, python.rc);
  assert.equal(result.stdout, python.stdout);
  const lineage = "lineage: v1 r1 without cross-PR lineage (AO_NO_DAEMON=1 turns lineage off)\n";
  assert.equal(result.stderr, python.stderr + lineage);
  const stable = ({ idempotency_key: _key, ...entry }: Record<string, unknown>) => entry;
  assert.deepEqual(stable(row), stable(python.row));
}

const origins = {
  "HTTPS origin": "https://example.invalid/owner/demo.git",
  "SSH origin with port": "ssh://git@example.invalid:2222/owner/demo.git",
  "SSH origin with IPv6 and port": "ssh://git@[2001:db8::1]:2222/owner/demo.git",
  "HTTPS origin with userinfo": "https://user:password@example.invalid:8443/owner/demo.git",
  "Git SCP origin": "git@example.invalid:owner/demo.git",
  "SCP origin with other SSH user": "worker@example.invalid:owner/demo.git",
  "HTTP origin": "http://example.invalid/owner/demo.git",
  "file URL origin": "file:///srv/git/demo.git",
  "local path origin": "/srv/git/demo.git",
};
const chained = {
  policy: "demo",
  boundRepo: "previous-demo",
  receiptRepo: "old-demo",
  recordedRepo: "demo",
  assets:
    "preferences:\n  ledger:\n    repo_aliases:\n      old-demo: previous-demo\n      previous-demo: demo\n",
};
const cases: Readonly<Record<string, Case>> = {
  "foreign receipt without explicit name": {
    policy: "demo",
    boundRepo: "foreign",
    expected: "refuse",
  },
  "local checkout with explicit name": { explicit: "demo" },
  "explicit name cannot override local checkout identity": {
    explicit: "foreign",
    boundRepo: "foreign",
    expected: "refuse",
  },
  "policy Repo-name with leading underscore": { policy: "_demo", boundRepo: "_demo" },
  "policy in the selected subdirectory": {
    subdirectory: "component",
    policy: "component-demo",
    boundRepo: "component-demo",
  },
  "policy Repo-name with leading dot takes precedence over origin": {
    policy: ".demo",
    origin: "https://example.invalid/owner/invalid%XY.git",
    boundRepo: ".demo",
  },
  "padded explicit name": {
    policy: "demo",
    explicit: " demo ",
    expected: "Repo-name needs Python",
  },
  "padded explicit alias and chained aliases": {
    ...chained,
    explicit: " old-demo ",
    expected: "Repo-name needs Python",
  },
  "explicit alias and chained aliases": { ...chained, explicit: "old-demo" },
  "git state override defers": {
    policy: "demo",
    receiptRepo: "foreign",
    gitIndex: true,
    expected: "defer",
  },
  "unreadable AGENTS.md defers": {
    unreadablePolicy: true,
    receiptRepo: "foreign",
    expected: "defer",
  },
  "an astral alias does not authorize a foreign receipt": {
    policy: "demo",
    receiptRepo: "foreign",
    assets: "preferences:\n  ledger:\n    repo_aliases:\n      '🚀': demo\n",
    expected: "refuse",
  },
  "foreign provisional receipt and local binding": {
    policy: "demo",
    receiptRepo: "foreign",
    expected: "refuse",
  },
  "hidden checkout directory is suspicious": {
    checkout: ".hidden",
    boundRepo: ".hidden",
    expected: "refuse",
  },
  "non-Git directory uses Python’s directory name fallback": { nonGit: true, expected: "defer" },
  "hidden origin falls through": { origin: "https://example.invalid/owner/.hidden.git" },
  "worktree-shaped origin falls through": { origin: "https://example.invalid/owner/wt-123.git" },
  "unknown origin falls through": { origin: "https://example.invalid/owner/unknown.git" },
  "origin without repo falls through": { origin: "https://example.invalid/" },
  "alias vouches for a hidden origin": {
    checkout: "work",
    origin: "https://example.invalid/owner/.hidden.git",
    assets: "preferences:\n  ledger:\n    repo_aliases:\n      .hidden: demo\n",
  },
  "escaped origin": {
    origin: "https://example.invalid/owner/demo%2Dapp.git",
    boundRepo: "demo-app",
  },
  "uppercase UNKNOWN is valid": {
    origin: "https://example.invalid/owner/UNKNOWN.git",
    boundRepo: "UNKNOWN",
  },
  "non-ASCII origin resolves through its alias": {
    origin: "https://example.invalid/owner/café.git",
    assets: "preferences: {ledger: {repo_aliases: {café: demo}}}\n",
    comparePython: true,
  },
  "percent-encoded non-ASCII origin resolves through its alias": {
    origin: "https://example.invalid/owner/caf%C3%A9.git",
    assets: "preferences: {ledger: {repo_aliases: {café: demo}}}\n",
    comparePython: true,
  },
  "an unknown percent escape stays literal in the repository alias": {
    origin: "https://example.invalid/owner/demo%XY.git",
    assets: "preferences: {ledger: {repo_aliases: {'demo%XY': demo}}}\n",
    comparePython: true,
  },
  "non-ASCII checkout directory resolves through its alias": {
    checkout: "café",
    assets: "preferences: {ledger: {repo_aliases: {café: demo}}}\n",
    comparePython: true,
  },
  "Unicode policy Repo-name rejects a mismatched receipt": { policy: "café", expected: "refuse" },
  "Unicode policy Repo-name maps to the selected repository": {
    policy: "café",
    assets: "preferences:\n  ledger:\n    repo_aliases:\n      café: demo\n",
    comparePython: true,
  },
  "an astral alias preserves a matching selection": {
    policy: "demo",
    assets: "preferences:\n  ledger:\n    repo_aliases:\n      '🚀': demo\n",
    comparePython: true,
  },
};

const originCases = Object.entries(origins).flatMap(([label, origin]): [string, Case][] => [
  [label, { checkout: "work", origin }],
  [
    `${label} with foreign receipt`,
    { checkout: "work", origin, boundRepo: "foreign", expected: "refuse" },
  ],
]);

for (const [label, scenario] of [...Object.entries(cases), ...originCases]) {
  void test(`review-round repository identity: ${label}`, (t) => {
    const dir = mkdtempSync(join(tmpdir(), "ao-selection-repo-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const [cwd, home, assets, path, catalog] = [
      scenario.checkout ?? "demo",
      "home",
      "assets.yaml",
      "ledger.jsonl",
      "catalog.yaml",
    ].map((name) => join(dir, name)) as [string, string, string, string, string];
    mkdirSync(cwd);
    mkdirSync(home);
    const repoDir = scenario.subdirectory === undefined ? cwd : join(cwd, scenario.subdirectory);
    if (repoDir !== cwd) mkdirSync(repoDir);
    const env = {
      PATH: process.env.PATH,
      HOME: home,
      TMPDIR: process.env.TMPDIR,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      AO_HOST_ID: "selection-test",
      AO_LEDGER_INDEX: "0",
      AO_NO_DAEMON: "1",
      GIT_AUTHOR_NAME: "Tester",
      GIT_COMMITTER_NAME: "Tester",
      GIT_AUTHOR_EMAIL: "test@example.invalid",
      GIT_COMMITTER_EMAIL: "test@example.invalid",
    };
    const git = (...args: string[]) => {
      const res = spawnSync("git", args, { cwd, env, encoding: "utf8" });
      assert.equal(res.status, 0, res.stderr);
      return res.stdout.trim();
    };
    let head = "a".repeat(40);
    if (scenario.nonGit !== true) {
      git("init", "-b", "main");
      if (scenario.policy !== undefined)
        writeFileSync(
          join(repoDir, "AGENTS.md"),
          `## Orchestration\n- Repo-name: ${scenario.policy}\n`,
        );
      git("add", ".");
      git("commit", "--allow-empty", "-m", "fixture");
      head = git("rev-parse", "HEAD");
      if (scenario.origin !== undefined) {
        git("remote", "add", "origin", scenario.origin);
        git("update-ref", "refs/remotes/origin/main", head);
        git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
      }
    }
    if (scenario.unreadablePolicy === true) mkdirSync(join(cwd, "AGENTS.md"));
    const boundRepo = scenario.boundRepo ?? "demo";
    const before = ledger(
      { ...RECEIPT, repo: scenario.receiptRepo ?? boundRepo, head },
      { ...BOUND, repo: boundRepo, head },
    );
    writeFileSync(assets, scenario.assets ?? "");
    writeFileSync(path, before);
    writeFileSync(
      catalog,
      "models:\n  - {id: gpt-6-3-astra, family: f1}\n  - {id: impl-x, family: f2}\n",
    );
    const args = [
      "--ref",
      "v1",
      "--repo-dir",
      repoDir,
      "--assets",
      assets,
      "--ledger",
      path,
      "--head",
      head,
      "--selection",
      SEL,
      "--implementer",
      "impl-x",
      "--catalog",
      catalog,
      "--result",
      "clean",
      "--now",
      NOW,
      ...(scenario.explicit === undefined ? [] : ["--repo-name", scenario.explicit]),
    ];
    function checkPythonProject() {
      if (
        scenario.nonGit !== true &&
        scenario.subdirectory === undefined &&
        scenario.comparePython !== true
      )
        return;
      const oracle = join(dir, "oracle.jsonl");
      writeFileSync(oracle, before);
      const py = runPython(
        cwd,
        args.map((v) => (v === path ? oracle : v)),
        { ...env, PATH: env.PATH ?? "", TMPDIR: env.TMPDIR ?? tmpdir() },
      );
      assert.equal(py.rc, 0, py.stdout);
      const row = JSON.parse(
        readFileSync(oracle, "utf8").trimEnd().split("\n").at(-1) ?? "{}",
      ) as typeof BOUND;
      assert.equal(row.repo, boundRepo);
      assert.equal(row.event, "review-round");
      return { ...py, stdout: py.stdout.replaceAll(oracle, path), row };
    }
    const python = checkPythonProject();
    const result = runReviewRoundCommand(args, {
      cwd,
      env: scenario.gitIndex === true ? { ...env, GIT_INDEX_FILE: join(dir, "index") } : env,
    });
    if (scenario.expected === "Repo-name needs Python") {
      assert.deepEqual(result, { status: "defer", reason: scenario.expected });
    } else if (scenario.expected === "defer") {
      assert.equal(result.status, "defer", JSON.stringify(result));
    } else {
      assert.equal(result.status, "handled", JSON.stringify(result));
      assert.equal(result.exitCode, scenario.expected === "refuse" ? 1 : 0, result.stdout);
      if (scenario.expected === "refuse")
        assert.ok(result.stdout.startsWith("action: --selection repository"), result.stdout);
    }
    const after = readFileSync(path, "utf8");
    if (scenario.expected !== undefined) {
      assert.equal(after, before);
      assert.equal(existsSync(`${path}.reviews.lock.sqlite`), false);
    } else {
      assert.ok(after.startsWith(before));
      const row = JSON.parse(after.trimEnd().split("\n").at(-1) ?? "{}") as typeof BOUND;
      assert.equal(row.event, "review-round");
      assert.equal(row.repo, scenario.recordedRepo ?? boundRepo);
      assert.equal(row.run_id, BOUND.worker_run);
      compareOracle(scenario, result, row, python);
    }
  });
}
