// Red->green tests for #3823 PR 2 (Adenda 10 + Adenda 11):
// committedRepoHistory (no --all, E03 vs E06, shallow, unreadable) and repo-identity alias gate.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { parseAssets, runGit, spawnUtf8Exec } from "../../core/entry.ts";
import { landCheckCmd } from "../landing/entry-p9b.ts";
import {
  landingPolicy,
  stop,
  type PolicyFacts,
  type PolicyInput,
  type Target,
} from "../landing/entry.ts";
import { committedRepoHistory, declaredNames, disjointFrom } from "./foreign-rows.ts";

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
  GIT_TERMINAL_PROMPT: "0",
  GIT_NO_LAZY_FETCH: "1",
};

function gitCmd(cwd: string, args: readonly string[]): string {
  const res = spawnSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8" });
  assert.equal(res.status, 0, `git ${args.join(" ")} failed: ${res.stderr}`);
  return res.stdout.trim();
}

function makeGit(cwd: string): Parameters<typeof committedRepoHistory>[1] {
  return (args, input) =>
    runGit(spawnUtf8Exec, ["--no-replace-objects", ...args], {
      cwd,
      env: GIT_ENV,
      keepEnv: Object.keys(GIT_ENV),
      ...(input ? { input } : {}),
    });
}

function commitAgents(dir: string, content: string | Buffer, message: string): string {
  writeFileSync(join(dir, "AGENTS.md"), content);
  gitCmd(dir, ["add", "AGENTS.md"]);
  gitCmd(dir, ["commit", "-m", message]);
  return gitCmd(dir, ["rev-parse", "HEAD"]);
}

function shallowClone(src: string, dest: string, depth: number): void {
  gitCmd(tmpdir(), ["clone", "--no-local", `--depth=${depth}`, `file://${src}`, dest]);
}

function withTmp(run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "ao-3823-pr2-"));
  try {
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const FAKE_TARGET: Target = {
  remote: "origin",
  head: "a".repeat(40),
  base: "b".repeat(40),
  branch: "main",
  tip: "b".repeat(40),
  fresh: true,
  policy: {},
  error: "",
  warnings: [],
  reason: "",
  fix: "",
  setup: "",
  kind: "",
  moved: false,
  adapter: false,
  resolve: "",
  ask: "",
  capPolicy: {},
  skillHold: null,
  rangeError: "",
  timedOut: false,
};

function makePolicyInput(
  repo: string,
  overrides: Partial<PolicyInput> & { a?: Record<string, unknown> } = {},
): PolicyInput {
  const { a: aOverrides, ...rest } = overrides;
  const a: Record<string, unknown> = {
    repo,
    ref: "PR-7",
    risk: "low",
    now: "2027-01-02T00:00:00Z",
    ...aOverrides,
  };
  const facts: PolicyFacts = {
    router: { admissionHold: () => null, bundle: () => null },
    now: () => ({ ms: Date.parse("2027-01-02T00:00:00Z"), offsetMinutes: 0 }),
    checkoutRef: (r) => r,
    projectRepoName: () => "example",
    isWorkTree: () => true,
    logRepo: () => "example",
    checkoutIdentity: () => ({ names: ["example"], inferred: [] }),
    ledgerRepos: () => [],
    reviewOptions: () => ({ cross_family_high_risk: false, scoped_cross_family_requirement: null }),
    legacyItemRefs: () => [],
    highRisk: () => false,
  };
  const loaded = parseAssets("", "assets.yaml");
  assert.ok(loaded.ok);
  return {
    a,
    replay: a,
    assets: loaded.assets,
    rawAssets: loaded.assets,
    policy: {},
    prepared: null,
    adapter: null,
    readJson: () => ({}),
    emit: () => undefined,
    receiptMode: false,
    localTip: null,
    loaded: { invalid: false, identity: { "Repo-name": "example" } },
    target: FAKE_TARGET,
    facts,
    ...rest,
  };
}

void test("declaredNames stays strictly fail-closed on shallow, E03, and E06", () => {
  withTmp((root) => {
    const src = join(root, "src");
    const shallow = join(root, "shallow");
    gitCmd(root, ["init", "-b", "main", src]);
    commitAgents(src, "## Orchestration\n- Repo-name: example\n", "init");
    commitAgents(src, "## Orchestration\n- Repo-name: example\n- Bogus-key: 1\n", "e03");
    assert.equal(declaredNames(src, makeGit(src)), undefined);

    const dup = join(root, "dup");
    gitCmd(root, ["init", "-b", "main", dup]);
    commitAgents(dup, "## Orchestration\n- Repo-name: a\n- Repo-name: b\n", "e06");
    commitAgents(dup, "## Orchestration\n- Repo-name: example\n", "head");
    assert.equal(declaredNames(dup, makeGit(dup)), undefined);

    shallowClone(src, shallow, 1);
    const sGit = makeGit(shallow);
    assert.equal(declaredNames(shallow, sGit), undefined);
    assert.equal(
      disjointFrom("other", "example", new Map(), () => declaredNames(shallow, sGit)),
      false,
    );
  });
});

void test("committedRepoHistory covers A1-A7 and E01-E06 without --all", () => {
  withTmp((root) => {
    // 1. A1-A6: shallow clone with intact HEAD Repo-name: example
    const src1 = join(root, "src1");
    const sh1 = join(root, "sh1");
    gitCmd(root, ["init", "-b", "main", src1]);
    commitAgents(src1, "## Orchestration\n- Repo-name: hidden-old\n", "old");
    commitAgents(src1, "## Orchestration\n- Repo-name: example\n", "head");
    shallowClone(src1, sh1, 1);
    const h1 = committedRepoHistory(sh1, makeGit(sh1));
    assert.equal(h1.current, "example");
    assert.deepEqual(h1.committed, ["example"]);
    assert.equal(h1.shallow, true);
    assert.equal(h1.complete, false);
    assert.equal(h1.ambiguousRepoName, false);
    assert.equal(h1.unreadablePolicy, false);

    // 2. A7 (E01): shallow clone with rename oldname -> example ABOVE shallow boundary
    const src7 = join(root, "src7");
    const sh7 = join(root, "sh7");
    gitCmd(root, ["init", "-b", "main", src7]);
    commitAgents(src7, "## Orchestration\n- Repo-name: ancient\n", "ancient");
    commitAgents(src7, "## Orchestration\n- Repo-name: oldname\n", "oldname");
    commitAgents(src7, "## Orchestration\n- Repo-name: example\n", "example");
    shallowClone(src7, sh7, 2);
    const h7 = committedRepoHistory(sh7, makeGit(sh7));
    assert.equal(h7.current, "example");
    assert.deepEqual(h7.committed, ["example", "oldname"]);
    assert.equal(h7.shallow, true);
    assert.equal(h7.complete, false);

    // 3. E02: shallow clone with missing baseTip still collects HEAD
    const h2 = committedRepoHistory(sh1, makeGit(sh1), "f".repeat(40));
    assert.deepEqual(h2.committed, ["example"]);
    assert.equal(h2.shallow, true);
    assert.equal(h2.unreadablePolicy, true);
    assert.equal(h2.complete, false);

    // 4. E03: full repo with invalid unrelated field + valid Repo-name: oldname -> complete=true
    const r3 = join(root, "e03");
    gitCmd(root, ["init", "-b", "main", r3]);
    commitAgents(r3, "## Orchestration\n- Unknown-field: bogus\n- Repo-name: oldname\n", "e03");
    commitAgents(r3, "## Orchestration\n- Repo-name: example\n", "head");
    const h3 = committedRepoHistory(r3, makeGit(r3));
    assert.equal(h3.current, "example");
    assert.deepEqual(h3.committed, ["example", "oldname"]);
    assert.equal(h3.complete, true);
    assert.equal(h3.shallow, false);
    assert.equal(h3.ambiguousRepoName, false);
    assert.equal(h3.unreadablePolicy, false);

    // 5. E04: shallow repo where HEAD deletes AGENTS.md, older reachable commit has example
    const src4 = join(root, "src4");
    const sh4 = join(root, "sh4");
    gitCmd(root, ["init", "-b", "main", src4]);
    commitAgents(src4, "## Orchestration\n- Repo-name: ancient\n", "ancient");
    commitAgents(src4, "## Orchestration\n- Repo-name: example\n", "example");
    unlinkSync(join(src4, "AGENTS.md"));
    gitCmd(src4, ["rm", "AGENTS.md"]);
    gitCmd(src4, ["commit", "-m", "delete agents"]);
    shallowClone(src4, sh4, 2);
    const h4 = committedRepoHistory(sh4, makeGit(sh4));
    assert.equal(h4.current, null);
    assert.deepEqual(h4.committed, ["example"]);
    assert.equal(h4.shallow, true);
    assert.equal(h4.complete, false);
  });
});

void test("committedRepoHistory covers E05, E06, symlink policy, and ignores unrelated --all branches", () => {
  withTmp((root) => {
    // 6. E05: HEAD has non-UTF-8 AGENTS.md, parent commit has example
    const r5 = join(root, "e05");
    gitCmd(root, ["init", "-b", "main", r5]);
    commitAgents(r5, "## Orchestration\n- Repo-name: example\n", "good");
    commitAgents(r5, Buffer.from([0xff, 0xfe, 0x00, 0x80]), "non-utf8");
    const h5 = committedRepoHistory(r5, makeGit(r5));
    assert.equal(h5.current, null);
    assert.deepEqual(h5.committed, ["example"]);
    assert.equal(h5.unreadablePolicy, true);
    assert.equal(h5.complete, false);

    // 7. A3 / E06: historical duplicate Repo-name: a then b -> neither a nor b collected; HEAD example collected
    const r6 = join(root, "e06");
    gitCmd(root, ["init", "-b", "main", r6]);
    const dupSha = commitAgents(r6, "## Orchestration\n- Repo-name: a\n- Repo-name: b\n", "dup");
    commitAgents(r6, "## Orchestration\n- Repo-name: example\n", "head");
    const h6 = committedRepoHistory(r6, makeGit(r6));
    assert.equal(h6.current, "example");
    assert.deepEqual(h6.committed, ["example"]);
    assert.equal(h6.ambiguousRepoName, true);
    assert.equal(h6.ambiguousCommit, dupSha);
    assert.equal(h6.complete, false);

    // 8. Symlink historical policy commit -> unreadablePolicy=true, HEAD example still collected
    const rSym = join(root, "sym");
    gitCmd(root, ["init", "-b", "main", rSym]);
    writeFileSync(join(rSym, "target.md"), "## Orchestration\n- Repo-name: symname\n");
    symlinkSync("target.md", join(rSym, "AGENTS.md"));
    gitCmd(rSym, ["add", "target.md", "AGENTS.md"]);
    gitCmd(rSym, ["commit", "-m", "symlink policy"]);
    unlinkSync(join(rSym, "AGENTS.md"));
    commitAgents(rSym, "## Orchestration\n- Repo-name: example\n", "head");
    const hSym = committedRepoHistory(rSym, makeGit(rSym));
    assert.deepEqual(hSym.committed, ["example"]);
    assert.equal(hSym.unreadablePolicy, true);
    assert.equal(hSym.complete, false);

    // 9. Extra red case 4: unrelated branch visible only in --all does NOT contaminate committedRepoHistory
    const rBranch = join(root, "branch");
    gitCmd(root, ["init", "-b", "main", rBranch]);
    commitAgents(rBranch, "## Orchestration\n- Repo-name: example\n", "main");
    gitCmd(rBranch, ["checkout", "-b", "unrelated"]);
    commitAgents(rBranch, "## Orchestration\n- Repo-name: sidebranch\n", "side");
    gitCmd(rBranch, ["checkout", "main"]);
    const hBranch = committedRepoHistory(rBranch, makeGit(rBranch));
    assert.deepEqual(hBranch.committed, ["example"]);
    assert.equal(hBranch.complete, true);
  });
});

void test("repo-identity alias gate: healthy E03 passes, shallow/E06 hold natively with w=0, projectConflict hook works", () => {
  withTmp((root) => {
    // Extra red case 1: healthy full repo with historical E03 commit and no conflict -> pass (no defer/hold)
    const r3 = join(root, "e03-pass");
    gitCmd(root, ["init", "-b", "main", r3]);
    commitAgents(r3, "## Orchestration\n- Unknown-field: bogus\n- Repo-name: oldname\n", "e03");
    commitAgents(r3, "## Orchestration\n- Repo-name: example\n", "head");
    const passRes = landingPolicy(makePolicyInput(r3));
    assert.ok(!("rc" in passRes), `expected pass, got ${JSON.stringify(passRes)}`);
    assert.equal(passRes.repo, "example");

    // Extra red case 2: shallow clone with hidden rename beneath cut + different --repo-name -> native hold (w=0, never alias)
    const srcSh = join(root, "src-sh");
    const sh = join(root, "sh");
    gitCmd(root, ["init", "-b", "main", srcSh]);
    commitAgents(srcSh, "## Orchestration\n- Repo-name: hidden-old\n", "old");
    commitAgents(srcSh, "## Orchestration\n- Repo-name: example\n", "head");
    shallowClone(srcSh, sh, 1);

    // Healthy shallow clone WITHOUT conflict -> normal pass (no spurious hold)
    const shPass = landingPolicy(makePolicyInput(sh));
    assert.ok(!("rc" in shPass), `expected shallow pass without conflict`);

    // Shallow clone WITH --repo-name candidate -> native hold (rc=3, recorded=null, names fetch --unshallow)
    const shHold = landingPolicy(makePolicyInput(sh, { a: { repo_name: "candidate" } }));
    assert.ok("rc" in shHold);
    assert.equal(shHold.rc, 3);
    assert.equal(shHold.recorded, null);
    assert.ok((shHold.action ?? "").includes("fetch --unshallow"));
    assert.ok(!(shHold.action ?? "").includes("repo_aliases"));

    // Same with --plan -> rc=1, recorded=null, recovery command preserves --plan (F3)
    const shPlanHold = landingPolicy(
      makePolicyInput(sh, { a: { repo_name: "candidate", plan: true } }),
    );
    assert.ok("rc" in shPlanHold);
    assert.equal(shPlanHold.rc, 1);
    assert.equal(shPlanHold.recorded, null);
    assert.ok((shPlanHold.action ?? "").includes("--plan"), shPlanHold.action ?? "");

    // F1: valid lowercase historical repo-name is collected with complete=true
    const rLow = join(root, "f1-lower");
    gitCmd(root, ["init", "-b", "main", rLow]);
    commitAgents(rLow, "## Orchestration\n- repo-name: oldlower\n", "lower");
    commitAgents(rLow, "## Orchestration\n- Repo-name: example\n", "head");
    const hLow = committedRepoHistory(rLow, makeGit(rLow));
    assert.deepEqual(hLow.committed, ["example", "oldlower"]);
    assert.equal(hLow.complete, true);

    // F2: readable side-branch baseTip with deleted intermediate ancestor commit -> incomplete, w=0 hold
    const rF2 = join(root, "f2-corrupt-anc");
    gitCmd(root, ["init", "-b", "main", rF2]);
    commitAgents(rF2, "## Orchestration\n- Repo-name: example\n", "main");
    gitCmd(rF2, ["checkout", "-b", "side"]);
    const midSha = commitAgents(rF2, "## Orchestration\n- Repo-name: old\n", "old");
    const sideTip = commitAgents(rF2, "## Orchestration\n- Repo-name: base\n", "base");
    gitCmd(rF2, ["checkout", "main"]);
    unlinkSync(join(rF2, ".git", "objects", midSha.slice(0, 2), midSha.slice(2)));
    const hF2 = committedRepoHistory(rF2, makeGit(rF2), sideTip);
    assert.equal(hF2.complete, false);
    assert.equal(hF2.unreadablePolicy, true);
    assert.ok(hF2.committed.includes("example") && hF2.committed.includes("base"));
    const f2Hold = landingPolicy(
      makePolicyInput(rF2, { localTip: sideTip, a: { repo_name: "candidate" } }),
    );
    assert.ok("rc" in f2Hold);
    assert.equal(f2Hold.rc, 3);
    assert.equal(f2Hold.recorded, null);
    assert.ok(!(f2Hold.action ?? "").includes("repo_aliases"));

    // Extra red case 3: E06 duplicate Repo-name row "b" -> native hold (rc=3, recorded=null, names commit, never alias)
    const r6 = join(root, "e06-hold");
    gitCmd(root, ["init", "-b", "main", r6]);
    const dupSha = commitAgents(r6, "## Orchestration\n- Repo-name: a\n- Repo-name: b\n", "dup");
    commitAgents(r6, "## Orchestration\n- Repo-name: example\n", "head");
    const e06Hold = landingPolicy(makePolicyInput(r6, { a: { repo_name: "candidate" } }));
    assert.ok("rc" in e06Hold);
    assert.equal(e06Hold.rc, 3);
    assert.equal(e06Hold.recorded, null);
    assert.ok(
      (e06Hold.action ?? "").includes(dupSha),
      `expected commit ${dupSha} in ${e06Hold.action}`,
    );
    assert.ok(!(e06Hold.action ?? "").includes("repo_aliases"));

    // projectConflict hook in admittedName short-circuits before admissionHold and alias gate
    const hooked = landingPolicy(
      makePolicyInput(sh, {
        a: { repo_name: "candidate" },
        projectConflict: (req) => stop(`hold landing; positive witness for ${req}`, 3),
      }),
    );
    assert.ok("rc" in hooked);
    assert.equal(hooked.rc, 3);
    assert.equal(hooked.recorded, null);
    assert.equal(hooked.action, "hold landing; positive witness for candidate");
  });
});

function writeStateFiles(root: string, name: string, legacyRepo: string) {
  const dir = join(root, name);
  gitCmd(root, ["init", "-b", "main", dir]);
  const [assetsPath, ledgerPath, gatesPath, receiptPath] = [
    join(dir, "assets.yaml"),
    join(dir, "ledger.jsonl"),
    join(dir, "gates.json"),
    join(dir, "receipt.json"),
  ];
  writeFileSync(
    assetsPath,
    `preferences:\n  review:\n    legacy_item_refs:\n      github.com/org/example#7:\n        repo: ${legacyRepo}\n        ref: PR-7\n`,
  );
  const initialLedger =
    JSON.stringify({
      event: "review-round",
      repo: legacyRepo,
      ref: "PR-7",
      base: "1".repeat(40),
      head: "2".repeat(40),
      result: "clean",
    }) + "\n";
  writeFileSync(ledgerPath, initialLedger);
  return { assetsPath, ledgerPath, gatesPath, receiptPath, initialLedger };
}

function writeForgeState(path: string, base: string, head: string): string {
  writeFileSync(
    path,
    JSON.stringify({
      repo: "github.com/org/example",
      target: "github.com/org/example#7",
      base,
      base_ref: "main",
      head,
      draft: false,
      checks: { state: "success", required: [], failing: [], pending: [] },
      merge_queue: false,
    }),
  );
  return path;
}

void test("end-to-end land-check CLI: shallow (cand), manual, and --plan preserve --plan with w=0", () => {
  withTmp((root) => {
    const [src, sh] = [join(root, "src"), join(root, "sh")];
    gitCmd(root, ["init", "-b", "main", src]);
    commitAgents(src, "## Orchestration\n- Repo-name: hidden-old\n", "old");
    const base = commitAgents(src, "## Orchestration\n- Repo-name: example\n", "base");
    writeFileSync(join(src, "change.txt"), "feature\n");
    gitCmd(src, ["add", "change.txt"]);
    gitCmd(src, ["commit", "-m", "pr-head"]);
    const head = gitCmd(src, ["rev-parse", "HEAD"]);
    shallowClone(src, sh, 2);
    gitCmd(sh, ["remote", "set-url", "origin", "https://github.com/org/example.git"]);
    gitCmd(sh, ["update-ref", "refs/remotes/origin/main", base]);

    const st = writeStateFiles(root, "state-sh", "candidate");
    const forgeState = writeForgeState(join(root, "forge-sh.json"), base, head);
    const env = { ...process.env, HOME: root, AO_ALLOW_PYTHON: "0", AO_NO_DAEMON: "1" };

    // Saved --forge-state + shallow (cand) -> native hold rc=3, w=0
    const res = landCheckCmd(
      [
        "land-check",
        "--repo",
        sh,
        "--repo-name",
        "candidate",
        "--ref",
        "github.com/org/example#7",
        "--target",
        "github.com/org/example#7",
        "--forge-state",
        forgeState,
        "--assets",
        st.assetsPath,
        "--ledger",
        st.ledgerPath,
        "--write-receipt",
        st.receiptPath,
        "--risk",
        "low",
      ],
      { cwd: root, env },
    );
    assert.equal(res.status, "handled");
    assert.equal(res.exitCode, 3, `stdout=${res.stdout} stderr=${res.stderr}`);
    assert.ok(res.stdout.includes("fetch --unshallow") && !res.stdout.includes("repo_aliases"));
    assert.equal(readFileSync(st.ledgerPath, "utf8"), st.initialLedger);
    assert.equal(existsSync(st.gatesPath), false);
    assert.equal(existsSync(st.receiptPath), false);

    // Absent manual --ref #7 + --plan (F3) -> rc=1, w=0, recovery command keeps --plan
    const planRes = landCheckCmd(
      [
        "land-check",
        "--plan",
        "--repo",
        sh,
        "--repo-name",
        "candidate",
        "--ref",
        "#7",
        "--base",
        base,
        "--head",
        head,
        "--assets",
        st.assetsPath,
        "--ledger",
        st.ledgerPath,
        "--risk",
        "low",
        "--now",
        "2027-01-02T00:00:00Z",
      ],
      { cwd: root, env },
    );
    assert.equal(planRes.status, "handled");
    assert.equal(planRes.exitCode, 1, `stdout=${planRes.stdout} stderr=${planRes.stderr}`);
    assert.ok(planRes.stdout.includes("fetch --unshallow"), planRes.stdout);
    assert.ok(planRes.stdout.includes("--plan"), `F3: expected --plan in ${planRes.stdout}`);
    assert.ok(!planRes.stdout.includes("repo_aliases"), planRes.stdout);
    assert.equal(readFileSync(st.ledgerPath, "utf8"), st.initialLedger);
    assert.equal(existsSync(st.gatesPath), false);
  });
});

void test("end-to-end land-check CLI: E06 rows a/b and lowercase duplicate repo-name (F1) hold with w=0", () => {
  withTmp((root) => {
    const env = { ...process.env, HOME: root, AO_ALLOW_PYTHON: "0", AO_NO_DAEMON: "1" };
    for (const [label, key, rowName] of [
      ["e06-a", "Repo-name", "a"],
      ["e06-b", "Repo-name", "b"],
      ["e06-lower", "repo-name", "b"],
    ] as const) {
      const repo = join(root, label);
      gitCmd(root, ["init", "-b", "main", repo]);
      const dupSha = commitAgents(repo, `## Orchestration\n- ${key}: a\n- ${key}: b\n`, "dup");
      const base = commitAgents(repo, `## Orchestration\n- ${key}: example\n`, "base");
      writeFileSync(join(repo, "change.txt"), "feature\n");
      gitCmd(repo, ["add", "change.txt"]);
      gitCmd(repo, ["commit", "-m", "pr-head"]);
      const head = gitCmd(repo, ["rev-parse", "HEAD"]);
      gitCmd(repo, ["remote", "add", "origin", "https://github.com/org/example.git"]);
      gitCmd(repo, ["update-ref", "refs/remotes/origin/main", base]);
      const st = writeStateFiles(root, `state-${label}`, rowName);
      const forgeState = writeForgeState(join(root, `forge-${label}.json`), base, head);
      const res = landCheckCmd(
        [
          "land-check",
          "--repo",
          repo,
          "--repo-name",
          rowName,
          "--ref",
          "github.com/org/example#7",
          "--target",
          "github.com/org/example#7",
          "--forge-state",
          forgeState,
          "--assets",
          st.assetsPath,
          "--ledger",
          st.ledgerPath,
          "--write-receipt",
          st.receiptPath,
          "--risk",
          "low",
        ],
        { cwd: root, env },
      );
      assert.equal(res.status, "handled", label);
      assert.equal(res.exitCode, 3, `${label}: stdout=${res.stdout} stderr=${res.stderr}`);
      assert.ok(res.stdout.includes(dupSha), `${label}: expected ${dupSha} in ${res.stdout}`);
      assert.ok(!res.stdout.includes("repo_aliases"), `${label}: ${res.stdout}`);
      assert.equal(readFileSync(st.ledgerPath, "utf8"), st.initialLedger, label);
      assert.equal(existsSync(st.gatesPath), false, label);
      assert.equal(existsSync(st.receiptPath), false, label);
    }
  });
});
