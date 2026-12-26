import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { runReviewRoundCommand } from "./review-round-cli.ts";
import { BOUND, ledger, NOW, RECEIPT, SEL } from "./selection-harness.process.test.ts";

interface Case {
  readonly origin?: string;
  readonly policy?: string;
  readonly explicit?: string;
  readonly boundRepo?: string;
  readonly receiptRepo?: string;
  readonly gitIndex?: boolean;
  readonly assets?: string;
  readonly expected?: "refuse" | "defer";
}
const cases: Readonly<Record<string, Case>> = {
  "origin with port": { origin: "ssh://git@github.com:22/owner/demo.git" },
  "origin with userinfo": { origin: "https://x-access-token@github.com/owner/demo.git" },
  "origin with other SSH user": { origin: "worker@github.com:owner/demo.git" },
  "HTTP origin": { origin: "http://github.com/owner/demo.git" },
  "file URL origin": { origin: "file:///srv/git/demo.git" },
  "local path origin": { origin: "/srv/git/demo.git" },
  "foreign receipt with port in origin": {
    origin: "ssh://git@github.com:22/owner/demo.git",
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
  "padded explicit name": { policy: "demo", explicit: " demo " },
  "git state override defers": { policy: "demo", gitIndex: true, expected: "defer" },
  "unsupported alias precedence defers": {
    policy: "demo",
    assets: "preferences:\n  ledger:\n    repo_aliases:\n      '🚀': demo\n",
    expected: "defer",
  },
  "foreign provisional receipt and local binding": {
    policy: "demo",
    receiptRepo: "foreign",
    expected: "refuse",
  },
};

for (const [label, scenario] of Object.entries(cases)) {
  void test(`review-round repository identity: ${label}`, (t) => {
    const dir = mkdtempSync(join(tmpdir(), "ao-selection-repo-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const [cwd, home, assets, path, catalog] = [
      "demo",
      "home",
      "assets.yaml",
      "ledger.jsonl",
      "catalog.yaml",
    ].map((name) => join(dir, name)) as [string, string, string, string, string];
    mkdirSync(cwd);
    mkdirSync(home);
    const env = {
      PATH: process.env.PATH,
      HOME: home,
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
    git("init", "-b", "main");
    if (scenario.origin !== undefined) git("remote", "add", "origin", scenario.origin);
    if (scenario.policy !== undefined)
      writeFileSync(join(cwd, "AGENTS.md"), `## Orchestration\n- Repo-name: ${scenario.policy}\n`);
    git("add", ".");
    git("commit", "--allow-empty", "-m", "fixture");
    const head = git("rev-parse", "HEAD");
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
    const result = runReviewRoundCommand(
      [
        "--ref",
        "v1",
        "--repo-dir",
        cwd,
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
      ],
      {
        cwd,
        env: scenario.gitIndex === true ? { ...env, GIT_INDEX_FILE: join(dir, "index") } : env,
      },
    );
    if (scenario.expected === "defer") {
      assert.equal(result.status, "defer", JSON.stringify(result));
    } else {
      assert.equal(result.status, "handled", JSON.stringify(result));
      assert.equal(result.exitCode, scenario.expected === "refuse" ? 1 : 0, result.stdout);
    }
    const after = readFileSync(path, "utf8");
    if (scenario.expected !== undefined) assert.equal(after, before);
    else
      assert.equal(
        (JSON.parse(after.trimEnd().split("\n").at(-1) ?? "{}") as { repo?: string }).repo,
        boundRepo,
      );
  });
}
