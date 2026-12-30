// #617 P4b: differential tests for the per-commit policy reader, repo_name_log, checkout_identity,
// and ref_rows against the real Python implementations over temporary Git checkouts and ledgers.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { answer, scratch } from "../../../tooling/process-fixtures/review-inputs.fixture.ts";
import { spawnExec } from "../../core/entry.ts";
import { checkoutGit } from "../../review-pack/hermetic-git.ts";
import {
  checkoutIdentity,
  LedgerAccessError,
  policyAtCommit,
  refRows,
  repoNameAtCommit,
  repoNameLog,
  reviewGit,
} from "./entry.ts";
import { python } from "./turn-harness.process.test.ts";

const GIT_ENV: Record<string, string> = {
  PATH: process.env.PATH ?? "",
  GIT_AUTHOR_NAME: "T",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "T",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
};

function gitRun(cwd: string, ...args: string[]): string {
  const result = spawnSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8" });
  assert.equal(result.status, 0, `${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

function commitAll(cwd: string, message: string): string {
  gitRun(cwd, "add", "-A");
  gitRun(cwd, "commit", "-q", "--allow-empty", "-m", message);
  return gitRun(cwd, "rev-parse", "HEAD");
}

function initRepo(dir: string, origin?: string): void {
  mkdirSync(dir, { recursive: true });
  gitRun(dir, "init", "-q", "-b", "main");
  if (origin !== undefined) gitRun(dir, "remote", "add", "origin", origin);
}

const body = String.raw`
import os
policy_mod = mod("orch_policy")
ident_mod = mod("orch_repo_identity")
loc_mod = mod("orch_identity_locality_io")

def policy_at(repo_dir, commit):
    try:
        loaded = policy_mod._load_repo_policy(core, repo_dir, check_fs=False, base_tip=commit)
    except ValueError as exc:
        return ["ValueError", str(exc)]
    return ["ok", {
        "found": loaded["found"],
        "source": loaded.get("source_rel"),
        "fields": dict(loaded["fields"]),
        "repo_name": loaded["parsed"].get("Repo-name"),
        "warnings": list(loaded["warnings"]),
        "has_error": bool(loaded["errors"]),
    }]

def name_log(repo_dir, revisions):
    proc = loc_mod.repo_name_log(core, repo_dir, revisions)
    return [proc.returncode, proc.stdout]

def ident(repo_dir, base_tip, aliases, include_inferred, revision):
    names = ident_mod.checkout_identity(
        core, repo_dir, base_tip=base_tip, aliases=aliases,
        include_inferred=include_inferred, revision=revision,
    )
    return {"names": sorted(names), "inferred": sorted(names.inferred)}

def ref_rows_op(path, ref, names, repo_dir, events, strict):
    seen = set(names)
    try:
        rows = ident_mod.ref_rows(core, path, ref, seen, repo_dir, events, strict=strict)
    except OSError:
        return ["OSError"]
    return ["ok", sorted(seen), [pos for pos, _ in rows]]

OPS = {
    "policy_at": policy_at,
    "name_log": name_log,
    "ident": ident,
    "ref_rows": ref_rows_op,
}
`;

void test("policyAtCommit and repoNameAtCommit match _load_repo_policy(base_tip=commit)", () => {
  scratch("ao-p4b-policy-", (top) => {
    const repo = join(top, "repo");
    initRepo(repo);

    writeFileSync(join(repo, "README.md"), "# empty\n");
    const cEmpty = commitAll(repo, "empty");

    mkdirSync(join(repo, ".agents"), { recursive: true });
    writeFileSync(
      join(repo, ".agents", "orchestration.md"),
      "\ufeff# Policy\n\n- Repo-name: alpha-repo\n- Implement: follow rules\n",
    );
    const cDot = commitAll(repo, "dot");

    writeFileSync(
      join(repo, "AGENTS.md"),
      "# Agents\n\n## Orchestration\n\n- Repo-name: beta-repo\n",
    );
    const cBoth = commitAll(repo, "both");

    gitRun(repo, "rm", "-q", ".agents/orchestration.md");
    const cAgents = commitAll(repo, "agents");

    writeFileSync(join(repo, "AGENTS.md"), Buffer.from([0x23, 0x20, 0xff, 0x0a]));
    const cBadUtf8 = commitAll(repo, "bad utf8");

    gitRun(repo, "rm", "-q", "AGENTS.md");
    symlinkSync("target", join(repo, ".agents"));
    const cDotLink = commitAll(repo, "dot symlink");

    gitRun(repo, "rm", "-q", ".agents");
    symlinkSync("missing", join(repo, "AGENTS.md"));
    const cAgentsLink = commitAll(repo, "agents symlink");

    gitRun(repo, "rm", "-q", "AGENTS.md");
    writeFileSync(join(repo, "AGENTS.md"), "# A\n\n## Orchestration\n\n- Repo-name: bad/name\n");
    const cInvalidName = commitAll(repo, "invalid name");

    writeFileSync(
      join(repo, "AGENTS.md"),
      "# A\n\n## Orchestration\n\n- Repo-name: alpha\n- Repo-name: beta\n",
    );
    const cDupName = commitAll(repo, "duplicate repo-name");

    writeFileSync(
      join(repo, "AGENTS.md"),
      "# A\n\n## Orchestration\n\n- Repo-name:\n- Repo-name: gamma\n",
    );
    const cBlankThenValid = commitAll(repo, "blank then valid repo-name");

    const treeSha = gitRun(repo, "rev-parse", `${cDot}^{tree}`);
    const missingSha = "0".repeat(40);
    const commits = [
      cEmpty,
      cDot,
      cBoth,
      cAgents,
      cBadUtf8,
      cDotLink,
      cAgentsLink,
      cInvalidName,
      cDupName,
      cBlankThenValid,
      treeSha,
      missingSha,
    ];
    const py = python(
      body,
      commits.map((commit) => ["policy_at", repo, commit]),
    );
    const git = checkoutGit({ cwd: repo, env: GIT_ENV });
    for (const [index, commit] of commits.entries()) {
      let ours: unknown;
      try {
        const policy = policyAtCommit(repo, commit, git);
        const repoName = repoNameAtCommit(repo, commit, git);
        ours = [
          "ok",
          [
            "ok",
            {
              found: policy.found,
              source: policy.source ?? null,
              fields: Object.fromEntries(policy.fields),
              repo_name: repoName ?? null,
              warnings: policy.warnings,
              has_error: policy.errors.length > 0,
            },
          ],
        ];
      } catch (error) {
        if (error instanceof Error && error.message.startsWith("fetch the exact live base commit"))
          ours = ["ok", ["ValueError", error.message]];
        else throw error;
      }
      assert.deepEqual(ours, py[index], `commit ${index} (${commit})`);
    }

    // F2: missing policy blob / subtree raises PyValueError instead of UTF-8 error.
    const realGit = checkoutGit({ cwd: repo, env: GIT_ENV });
    const missingBlobGit = (args: readonly string[]) =>
      args[0] === "cat-file" && args[1] === "blob"
        ? { code: 128, stdout: "", stderr: "", text: "", stdoutBytes: new Uint8Array() }
        : realGit(args);
    assert.throws(
      () => policyAtCommit(repo, cDot, missingBlobGit),
      (err: unknown) =>
        err instanceof Error &&
        err.message === "fetch the exact live base commit and its tree from the trusted remote",
    );
    const missingSubtreeGit = (args: readonly string[]) =>
      args[0] === "ls-tree" && args.includes("orchestration.md")
        ? { code: 128, stdout: "", stderr: "", text: "", stdoutBytes: new Uint8Array() }
        : realGit(args);
    assert.throws(
      () => policyAtCommit(repo, cDot, missingSubtreeGit),
      (err: unknown) =>
        err instanceof Error &&
        err.message === "fetch the exact live base commit and its tree from the trusted remote",
    );
  });
});

void test("checkoutIdentity and repoNameLog match Python across renames, baseTip, aliases, and inference", () => {
  scratch("ao-p4b-ident-", (top) => {
    const repo = join(top, "plain-checkout-name");
    initRepo(repo, "https://github.com/org/inferred-origin.git");

    mkdirSync(join(repo, ".agents"), { recursive: true });
    writeFileSync(join(repo, ".agents", "orchestration.md"), "# P\n\n- Repo-name: old-name\n");
    const c1 = commitAll(repo, "old-name");

    gitRun(repo, "checkout", "-q", "-b", "side");
    writeFileSync(join(repo, ".agents", "orchestration.md"), "# P\n\n- Repo-name: side-name\n");
    const sideTip = commitAll(repo, "side-name");

    gitRun(repo, "checkout", "-q", "main");
    writeFileSync(join(repo, ".agents", "orchestration.md"), "# P\n\n- Repo-name: current-name\n");
    const c2 = commitAll(repo, "current-name");

    const undeclared = join(top, "my-app-dir");
    initRepo(undeclared, "git@github.com:org/encoded%20repo.git");
    writeFileSync(join(undeclared, "README.md"), "# r\n");
    commitAll(undeclared, "init");

    const suspicious = join(top, "t3-abcdef");
    initRepo(suspicious, "git@github.com:org/wt-123.git");
    writeFileSync(join(suspicious, "README.md"), "# r\n");
    commitAll(suspicious, "init");

    const unreadable = join(top, "unreadable-repo");
    initRepo(unreadable, "https://github.com/org/unreadable-origin.git");
    writeFileSync(join(unreadable, "AGENTS.md"), "# A\n\n## Orchestration\n\n- Repo-name: x\n");
    commitAll(unreadable, "init");
    chmodSync(join(unreadable, "AGENTS.md"), 0o000);

    const linkedMain = join(top, "linked-main");
    initRepo(linkedMain);
    writeFileSync(join(linkedMain, "README.md"), "# l\n");
    commitAll(linkedMain, "init");
    const linkedWt = join(top, "linked-wt");
    gitRun(linkedMain, "worktree", "add", "-q", "-b", "wt-branch", linkedWt, "HEAD");

    const pctRepo = join(top, "pct-repo");
    initRepo(pctRepo, "git@github.com:org/100%repo.git");
    writeFileSync(join(pctRepo, "README.md"), "# p\n");
    commitAll(pctRepo, "init");

    const badPortRepo = join(top, "bad-port-repo");
    initRepo(badPortRepo, "ssh://git@host:abc/org/portrepo.git");
    writeFileSync(join(badPortRepo, "README.md"), "# b\n");
    commitAll(badPortRepo, "init");

    const symRepo = join(top, "real-sym-root");
    initRepo(symRepo);
    mkdirSync(join(symRepo, "a", "b"), { recursive: true });
    writeFileSync(join(symRepo, "README.md"), "# s\n");
    commitAll(symRepo, "init");
    const symSub = join(top, "sym-sub");
    symlinkSync(join(symRepo, "a", "b"), symSub);

    const aliases = { "old-name": "canonical-old", "wt-123": "mapped-wt" };
    const cases: readonly [string, string | null, Record<string, string>, boolean, string][] = [
      [repo, null, {}, false, "HEAD"],
      [repo, sideTip, {}, false, "HEAD"],
      [repo, sideTip, aliases, false, c1],
      [repo, null, aliases, true, c2],
      [undeclared, null, {}, true, "HEAD"],
      [undeclared, null, {}, false, "HEAD"],
      [suspicious, null, aliases, true, "HEAD"],
      [suspicious, null, {}, true, "HEAD"],
      [unreadable, null, {}, false, "HEAD"],
      [linkedWt, null, {}, true, "HEAD"],
      [pctRepo, null, {}, true, "HEAD"],
      [badPortRepo, null, {}, true, "HEAD"],
      [symSub, null, {}, true, "HEAD"],
    ];

    try {
      const logOps = [
        ["name_log", repo, ["HEAD"]],
        ["name_log", repo, ["HEAD", sideTip]],
      ] as const;
      const identOps = cases.map((args) => ["ident", ...args] as const);
      const answers = python(body, [...logOps, ...identOps]);
      const git = checkoutGit({ cwd: repo, env: GIT_ENV });

      for (const [index, [, , revisions]] of logOps.entries()) {
        const res = repoNameLog(git, revisions);
        assert.deepEqual(["ok", [res.code, res.stdout]], answers[index]);
      }
      for (const [index, [dir, baseTip, aliasObj, includeInferred, revision]] of cases.entries()) {
        const aliasMap = new Map(Object.entries(aliasObj));
        const got = answer(() =>
          checkoutIdentity(
            dir,
            { baseTip, aliases: aliasMap, includeInferred, revision },
            checkoutGit({ cwd: dir, env: GIT_ENV }),
          ),
        );
        assert.notEqual(got, "deferred", `case ${index}`);
        const [, value] = got as ["ok", { names: Set<string>; inferred: Set<string> }];
        assert.deepEqual(
          ["ok", { names: [...value.names].sort(), inferred: [...value.inferred].sort() }],
          answers[logOps.length + index],
          `case ${index}`,
        );
      }
    } finally {
      chmodSync(join(unreadable, "AGENTS.md"), 0o644);
    }
  });
});

void test("refRows matches Python ref_rows for commit-verified repos, event filters, and strict errors", () => {
  scratch("ao-p4b-refrows-", (top) => {
    const repo = join(top, "repo");
    initRepo(repo);
    writeFileSync(join(repo, "a.txt"), "1\n");
    const c1 = commitAll(repo, "c1");
    writeFileSync(join(repo, "a.txt"), "2\n");
    const c2 = commitAll(repo, "c2");
    const missingSha = "f".repeat(40);

    const ledger = join(top, "ledger.jsonl");
    const entries = [
      { event: "review-round", repo: "org/legacy-one", ref: "PR-12", base: c1, head: c2 },
      { event: "review-round", repo: "org/other-ref", ref: "PR-99", base: c1, head: c2 },
      { event: "select", repo: "org/delta-repo", ref: "12", delta_from: c1 },
      { event: "review-round", repo: "org/missing-sha", ref: "PR-12", base: missingSha },
      { event: "review-round", repo: "org/old-head-repo", ref: "pr-12", old_head: c2 },
      { event: "note", repo: "org/no-sha", ref: "PR-12" },
    ];
    writeFileSync(
      ledger,
      [...entries.map((row) => JSON.stringify(row)), "not json", "[]"].join("\n") + "\n",
    );

    const missingLedger = join(top, "does-not-exist.jsonl");
    const blockedLedger = join(top, "blocked.jsonl");
    writeFileSync(blockedLedger, JSON.stringify(entries[0]) + "\n");
    chmodSync(blockedLedger, 0o000);

    const cases: readonly [string, string, string[], readonly string[] | null, boolean][] = [
      [ledger, "PR-12", ["base-name"], null, true],
      [ledger, "PR-12", ["base-name"], ["review-round"], true],
      [ledger, "PR-12", ["base-name"], ["select"], false],
      [ledger, "PR-99", [], null, true],
      [missingLedger, "PR-12", ["x"], null, true],
      [blockedLedger, "PR-12", ["x"], null, true],
    ];

    try {
      const py = python(
        body,
        cases.map((args) => ["ref_rows", args[0], args[1], args[2], repo, args[3], args[4]]),
      );
      const git = reviewGit(spawnExec, { cwd: repo, env: GIT_ENV, keepEnv: Object.keys(GIT_ENV) });
      for (const [index, [path, ref, initial, events, strict]] of cases.entries()) {
        const seen = new Set(initial);
        let ours: unknown;
        try {
          const rows = refRows(path, ref, seen, repo, { events, strict, git });
          ours = ["ok", ["ok", [...seen].sort(), rows.map(([pos]) => pos)]];
        } catch (error) {
          if (error instanceof LedgerAccessError) ours = ["ok", ["OSError"]];
          else throw error;
        }
        assert.deepEqual(ours, py[index], `case ${index}`);
      }
    } finally {
      chmodSync(blockedLedger, 0o644);
    }
  });
});
