// Red->green differential tests (`AO_ALLOW_PYTHON=0` vs Python) for `reviewed-range.ts`:
// 1. Candidate tree SHA capture (`orch_review_candidate.capture` — U3 18 Measure A cases):
//    clean capture, uppercase tree SHA, exact retry after commit & restage (same event trace on
//    independent copies), candidate at cap, index drift refusal, every ineligible flag refusal,
//    invalid evidence refusal, `--from-report` pre-lock deferral, and blob/tag negative controls.
// 2. Remote default-tip discovery (`_fetched_default_tips`) and unverified-base refusals
//    (`_unverified_review_base`): unique `origin/HEAD` discovery, forge-item remote matching,
//    ambiguous multi-remote tips, outside-target-history refusal, criss-cross no-unique-merge-base,
//    shallow `--unshallow` hint, `--delta-from` / `--repo` retry formatting, and promisor deferral.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { makeBox, NOW, pinUuid, runPython } from "./cra5a-fixtures.process.test.ts";
import { checkoutRange, Defer, PyValueError } from "./node-round-adapters.ts";
import { runReviewRoundCommand } from "./review-round-cli.ts";

const GIT_ENV = (home: string): Record<string, string> => ({
  PATH: process.env.PATH ?? "",
  HOME: home,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.invalid",
  GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
  GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
});

function git(cwd: string, env: Record<string, string>, ...args: string[]): string {
  const out = spawnSync("git", args, { cwd, env, encoding: "utf8" });
  assert.equal(out.status, 0, `git ${args.join(" ")}: ${out.stderr}`);
  return out.stdout.trim();
}

function stripKeys(jsonl: string): string {
  return jsonl
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => {
      const { idempotency_key: _k, ...rest } = JSON.parse(line) as Record<string, unknown>;
      return JSON.stringify(rest);
    })
    .join("\n");
}

function initCandidateRepo(root: string, env: Record<string, string>, remoteUrl?: string) {
  git(root, env, "init", "-q", "-b", "main");
  writeFileSync(join(root, "AGENTS.md"), "## Orchestration\n- Repo-name: widget\n");
  git(root, env, "add", "AGENTS.md");
  git(root, env, "commit", "-q", "-m", "base");
  const base = git(root, env, "rev-parse", "HEAD");
  git(root, env, "remote", "add", "origin", remoteUrl ?? ".");
  git(root, env, "update-ref", "refs/remotes/origin/main", base);
  git(root, env, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  writeFileSync(join(root, "app.txt"), "v1\n");
  git(root, env, "add", "app.txt");
  git(root, env, "commit", "-q", "-m", "parent");
  const parent = git(root, env, "rev-parse", "HEAD");
  writeFileSync(join(root, "app.txt"), "v2-staged\n");
  git(root, env, "add", "app.txt");
  const tree = git(root, env, "write-tree");
  const blob = git(root, env, "rev-parse", `${parent}:app.txt`);
  git(root, env, "tag", "-a", "-m", "v1", "v1", parent);
  const tag = git(root, env, "rev-parse", "v1");
  return { base, parent, tree, blob, tag };
}

type Shas = ReturnType<typeof initCandidateRepo>;

function makePairCopies(
  t: TestContext,
  opts: {
    assets?: string;
    remoteUrl?: string;
    mutate?: (copy: { root: string; gitEnv: Record<string, string>; shas: Shas }) => void;
  } = {},
) {
  const makeOne = () => {
    const root = mkdtempSync(join(tmpdir(), "ao-cand-copy-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const gitEnv = GIT_ENV(root);
    const shas = initCandidateRepo(root, gitEnv, opts.remoteUrl);
    const copy = { root, gitEnv, shas };
    opts.mutate?.(copy);
    const box = makeBox(opts.assets ?? "");
    return { ...copy, ...box, env: { ...box.env, AO_NO_DAEMON: "1" } };
  };
  return [makeOne(), makeOne()] as const;
}

function normalizePaths(text: string, copy: { root: string; assets: string; tsLedger: string }) {
  return text
    .replaceAll(copy.root, "<ROOT>")
    .replaceAll(copy.assets, "<ASSETS>")
    .replaceAll(copy.tsLedger, "<LEDGER>");
}

const LINEAGE_NOTICE =
  "lineage: v1 r1 without cross-PR lineage (AO_NO_DAEMON=1 turns lineage off)\n";

function runIndependentPair(
  t: TestContext,
  opts: {
    assets?: string;
    remoteUrl?: string;
    args: (shas: Shas) => string[];
    mutate?: (copy: { root: string; gitEnv: Record<string, string>; shas: Shas }) => void;
    expectRc?: number;
  },
) {
  pinUuid(t);
  const [pyCopy, tsCopy] = makePairCopies(t, opts);
  const argvFor = (c: typeof pyCopy) => [
    ...opts.args(c.shas),
    "--repo-dir",
    c.root,
    "--assets",
    c.assets,
    "--ledger",
    c.tsLedger,
    "--now",
    NOW,
  ];
  const py = runPython(pyCopy.root, argvFor(pyCopy), pyCopy.env);
  const ts = runReviewRoundCommand(argvFor(tsCopy), {
    cwd: tsCopy.root,
    env: { ...tsCopy.env, AO_ALLOW_PYTHON: "0" },
  });
  assert.equal(ts.status, "handled", JSON.stringify({ py, ts }));
  assert.equal(ts.exitCode, py.rc, JSON.stringify({ py, ts }));
  if (opts.expectRc !== undefined) assert.equal(py.rc, opts.expectRc, py.stdout);
  assert.equal(normalizePaths(ts.stdout, tsCopy), normalizePaths(py.stdout, pyCopy));
  assert.equal(ts.stderr.replace(LINEAGE_NOTICE, ""), py.stderr);
  const tsLedgerText = readFileSync(tsCopy.tsLedger, "utf8");
  const pyLedgerText = readFileSync(pyCopy.tsLedger, "utf8");
  assert.equal(stripKeys(tsLedgerText), stripKeys(pyLedgerText));
  return { pyCopy, tsCopy, py, ts, ledger: tsLedgerText };
}

void test("candidate tree SHA records cleanly, binds staged manifest, and matches Python on uppercase SHA", (t) => {
  for (const upper of [false, true]) {
    const out = runIndependentPair(t, {
      args: ({ base, tree }) => [
        "--ref",
        "EX-654",
        "--run-id",
        "review",
        "--base",
        base,
        "--head",
        upper ? tree.toUpperCase() : tree,
        "--evidence",
        "checks:passed",
        "--result",
        "clean",
      ],
      expectRc: 0,
    });
    assert.ok(out.py.stdout.includes("git commit"), out.py.stdout);
    assert.ok(out.py.stdout.includes("orch.py land-check"), out.py.stdout);
    const rows = out.ledger
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    const round = rows.find((r) => r.event === "review-round");
    assert.ok(round !== undefined);
    assert.equal(round.head, out.tsCopy.shas.tree);
    assert.equal(round.candidate_parent, out.tsCopy.shas.parent);
    assert.equal(round.dirty, true);
    assert.equal(typeof round.candidate_sha256, "string");
    assert.equal(String(round.candidate_sha256).length, 64);
    assert.equal(Object.hasOwn(round, "_candidate"), false);
  }
});

void test("candidate tree SHA at cap prints commit action instead of --cap", (t) => {
  const out = runIndependentPair(t, {
    assets: "preferences:\n  review:\n    max_rounds: 1\n",
    args: ({ base, tree }) => [
      "--ref",
      "EX-654",
      "--run-id",
      "review",
      "--base",
      base,
      "--head",
      tree,
      "--evidence",
      "checks:passed",
      "--result",
      "clean",
    ],
    expectRc: 0,
  });
  assert.ok(out.py.stdout.includes("round: 1/1"), out.py.stdout);
  assert.ok(out.py.stdout.includes("git commit"), out.py.stdout);
  assert.ok(!out.py.stdout.includes("--cap"), out.py.stdout);
});

void test("same event trace on independent copies: record candidate, commit, restage, and retry identically", (t) => {
  pinUuid(t);
  const [pyCopy, tsCopy] = makePairCopies(t);
  const argvFor = (c: typeof pyCopy) => [
    "--ref",
    "EX-654",
    "--run-id",
    "review",
    "--base",
    c.shas.base,
    "--head",
    c.shas.tree,
    "--evidence",
    "checks:passed",
    "--result",
    "clean",
    "--repo-dir",
    c.root,
    "--assets",
    c.assets,
    "--ledger",
    c.tsLedger,
    "--now",
    NOW,
  ];
  const py1 = runPython(pyCopy.root, argvFor(pyCopy), pyCopy.env);
  const ts1 = runReviewRoundCommand(argvFor(tsCopy), {
    cwd: tsCopy.root,
    env: { ...tsCopy.env, AO_ALLOW_PYTHON: "0" },
  });
  assert.equal(ts1.status, "handled");
  assert.equal(ts1.exitCode, py1.rc);
  assert.equal(normalizePaths(ts1.stdout, tsCopy), normalizePaths(py1.stdout, pyCopy));
  assert.equal(ts1.stderr.replace(LINEAGE_NOTICE, ""), py1.stderr);
  assert.equal(
    stripKeys(readFileSync(tsCopy.tsLedger, "utf8")),
    stripKeys(readFileSync(pyCopy.tsLedger, "utf8")),
  );

  // Same subsequent event trace on both independent copies: commit candidate, then stage new edit.
  for (const copy of [pyCopy, tsCopy]) {
    git(copy.root, copy.gitEnv, "commit", "-q", "-m", "candidate");
    writeFileSync(join(copy.root, "app.txt"), "v3-restaged\n");
    git(copy.root, copy.gitEnv, "add", "app.txt");
  }
  const tsBefore = readFileSync(tsCopy.tsLedger, "utf8");
  const pyBefore = readFileSync(pyCopy.tsLedger, "utf8");

  const py2 = runPython(pyCopy.root, argvFor(pyCopy), pyCopy.env);
  const ts2 = runReviewRoundCommand(argvFor(tsCopy), {
    cwd: tsCopy.root,
    env: { ...tsCopy.env, AO_ALLOW_PYTHON: "0" },
  });
  assert.equal(ts2.status, "handled");
  assert.equal(ts2.exitCode, 0);
  assert.equal(ts2.exitCode, py2.rc);
  assert.equal(normalizePaths(ts2.stdout, tsCopy), normalizePaths(py2.stdout, pyCopy));
  assert.equal(ts2.stderr, py2.stderr);
  assert.ok(ts2.stdout.includes("candidate already recorded"), ts2.stdout);
  assert.equal(readFileSync(tsCopy.tsLedger, "utf8"), tsBefore);
  assert.equal(readFileSync(pyCopy.tsLedger, "utf8"), pyBefore);
});

void test("ineligible candidate tree SHA flags and index drift refuse matching Python with zero writes or locks", (t) => {
  const cases: readonly [string, (r: Shas) => string[]][] = [
    ["dirty", () => ["--result", "clean", "--dirty"]],
    ["findings", () => ["--result", "findings"]],
    ["finding-class", () => ["--result", "clean", "--finding-class", "follow-up"]],
    ["delta-from", (r) => ["--result", "clean", "--delta-from", r.parent]],
    ["rebase-from", (r) => ["--result", "clean", "--rebase-from", `${r.base}..${r.parent}`]],
    ["merge-from", (r) => ["--result", "clean", "--merge-from", `${r.base}..${r.parent}`]],
    ["resolves", () => ["--result", "clean", "--resolves", "r0"]],
    ["missing-evidence", () => ["--result", "clean"]],
  ];
  for (const [name, extra] of cases) {
    const out = runIndependentPair(t, {
      args: (r) => [
        "--ref",
        "EX-654",
        "--run-id",
        "review",
        "--base",
        r.base,
        "--head",
        r.tree,
        ...(name === "missing-evidence" ? [] : ["--evidence", "checks:passed"]),
        ...extra(r),
      ],
      expectRc: 1,
    });
    assert.equal(out.ledger, "", name);
    assert.equal(
      lstatSync(`${out.tsCopy.tsLedger}.reviews.lock.sqlite`, { throwIfNoEntry: false }),
      undefined,
      name,
    );
  }

  // Index changed while reviewing refuses cleanly matching Python.
  const drifted = runIndependentPair(t, {
    mutate: ({ root, gitEnv }) => {
      writeFileSync(join(root, "app.txt"), "concurrent\n");
      git(root, gitEnv, "add", "app.txt");
    },
    args: ({ base, tree }) => [
      "--ref",
      "EX-654",
      "--run-id",
      "review",
      "--base",
      base,
      "--head",
      tree,
      "--evidence",
      "checks:passed",
      "--result",
      "clean",
    ],
    expectRc: 1,
  });
  assert.ok(drifted.py.stdout.includes("stage the reviewed tree"), drifted.py.stdout);
  assert.equal(drifted.ledger, "");
});

void test("negative controls: blob/tag heads never enter candidate capture; --from-report candidate defers cleanly", (t) => {
  for (const kind of ["blob", "tag"] as const) {
    const out = runIndependentPair(t, {
      args: (r) => [
        "--ref",
        "EX-654",
        "--run-id",
        "review",
        "--base",
        r.base,
        "--head",
        kind === "blob" ? r.blob : r.tag,
        "--evidence",
        "checks:passed",
        "--result",
        "clean",
      ],
      expectRc: 1,
    });
    assert.ok(out.py.stdout.includes("commit unavailable"), out.py.stdout);
    assert.equal(out.ledger, "");
  }

  // --from-report with a tree SHA defers pre-lock without writing anything.
  const [, tsCopy] = makePairCopies(t);
  const report = join(tsCopy.root, "report.md");
  writeFileSync(report, "VERDICT: clean\nFINDINGS: none\n");
  const argv = [
    "--ref",
    "EX-654",
    "--run-id",
    "review",
    "--base",
    tsCopy.shas.base,
    "--head",
    tsCopy.shas.tree,
    "--evidence",
    "checks:passed",
    "--from-report",
    report,
    "--repo-dir",
    tsCopy.root,
    "--assets",
    tsCopy.assets,
    "--ledger",
    tsCopy.tsLedger,
    "--now",
    NOW,
  ];
  const ts = runReviewRoundCommand(argv, { cwd: tsCopy.root, env: tsCopy.env });
  assert.equal(ts.status, "defer", JSON.stringify(ts));
  assert.equal(readFileSync(tsCopy.tsLedger, "utf8"), "");
  assert.equal(
    lstatSync(`${tsCopy.tsLedger}.reviews.lock.sqlite`, { throwIfNoEntry: false }),
    undefined,
  );
});

void test("remote default-tip discovery and unverified-base refusals match Python without writes or locks", (t) => {
  const setupBranch = (
    c: { root: string; gitEnv: Record<string, string>; shas: Shas },
    after?: (featHead: string) => void,
  ) => {
    git(c.root, c.gitEnv, "reset", "--hard", "HEAD");
    git(c.root, c.gitEnv, "checkout", "-q", "-b", "feat", c.shas.base);
    writeFileSync(join(c.root, "feat.txt"), "feat\n");
    git(c.root, c.gitEnv, "add", "feat.txt");
    git(c.root, c.gitEnv, "commit", "-q", "-m", "feat");
    const featHead = git(c.root, c.gitEnv, "rev-parse", "HEAD");
    after?.(featHead);
    return featHead;
  };

  // Case A: no unique fetched default tip (origin/HEAD deleted) -> refuses with fetch --all & zero writes.
  {
    let featHead = "";
    const out = runIndependentPair(t, {
      mutate: (c) => {
        featHead = setupBranch(c, () => {
          git(c.root, c.gitEnv, "update-ref", "refs/remotes/origin/main", c.shas.parent);
          git(c.root, c.gitEnv, "symbolic-ref", "--delete", "refs/remotes/origin/HEAD");
        });
      },
      args: (r) => [
        "--ref",
        "EX-654",
        "--run-id",
        "r2",
        "--base",
        r.parent,
        "--head",
        featHead,
        "--evidence",
        "checks:passed",
        "--result",
        "clean",
      ],
      expectRc: 1,
    });
    assert.ok(out.ts.stdout.includes("cannot verify --base"), out.ts.stdout);
    assert.ok(out.ts.stdout.includes("fetch --all"), out.ts.stdout);
    assert.equal(out.ledger, "");
    assert.equal(
      lstatSync(`${out.tsCopy.tsLedger}.reviews.lock.sqlite`, { throwIfNoEntry: false }),
      undefined,
    );
  }

  // Case B: origin/HEAD points at base while --base is a side commit outside origin/main.
  {
    let featHead = "";
    const out = runIndependentPair(t, {
      mutate: (c) => {
        featHead = setupBranch(c);
      },
      args: (r) => [
        "--ref",
        "EX-654",
        "--run-id",
        "r3",
        "--base",
        r.parent,
        "--head",
        featHead,
        "--evidence",
        "checks:passed",
        "--result",
        "clean",
      ],
      expectRc: 1,
    });
    assert.ok(out.ts.stdout.includes("outside the fetched target history"), out.ts.stdout);
    assert.equal(out.ledger, "");
  }

  // Case C: forge item with two matching remotes holding distinct default tips -> ambiguous refusal.
  {
    let featHead = "";
    const out = runIndependentPair(t, {
      remoteUrl: "https://github.com/acme/widget.git",
      mutate: (c) => {
        featHead = setupBranch(c, () => {
          git(c.root, c.gitEnv, "remote", "add", "mirror", "https://github.com/acme/widget.git");
          git(c.root, c.gitEnv, "update-ref", "refs/remotes/mirror/main", c.shas.parent);
          git(
            c.root,
            c.gitEnv,
            "symbolic-ref",
            "refs/remotes/mirror/HEAD",
            "refs/remotes/mirror/main",
          );
        });
      },
      args: (r) => [
        "--ref",
        "github.com/acme/widget#1",
        "--run-id",
        "r4",
        "--base",
        r.parent,
        "--head",
        featHead,
        "--evidence",
        "checks:passed",
        "--result",
        "clean",
      ],
      expectRc: 1,
    });
    assert.ok(out.ts.stdout.includes("cannot verify --base"), out.ts.stdout);
    assert.equal(out.ledger, "");
  }

  // Case D: unique fetched default tip discovered when target tip is omitted (`reviewedRange` directly).
  {
    const [, copy] = makePairCopies(t, {
      remoteUrl: "https://github.com/acme/widget.git",
      mutate: (c) => {
        setupBranch(c, () => {
          git(c.root, c.gitEnv, "update-ref", "refs/remotes/origin/main", c.shas.parent);
        });
      },
    });
    const featHead = git(copy.root, copy.gitEnv, "rev-parse", "HEAD");
    const printed: string[] = [];
    const range = checkoutRange(copy.gitEnv)(
      copy.root,
      {
        ref: "github.com/acme/widget#1",
        repo: null,
        repo_dir: copy.root,
        base: copy.shas.parent,
        head: featHead,
        delta_from: null,
        evidence: ["checks:passed"],
        report: null,
        dirty: false,
        result: "clean",
      },
      undefined,
      (line) => printed.push(line),
    );
    assert.equal(range.base, copy.shas.base);
    assert.equal(range.head, featHead);
    assert.deepEqual(printed, [
      `review base: ${copy.shas.parent} -> ${copy.shas.base} (merge-base)`,
    ]);
  }

  // Case E: promisor remote on unverified base defers unchanged (zero lazy fetch, zero refusal).
  {
    const [, copy] = makePairCopies(t, {
      mutate: (c) => {
        setupBranch(c, () => {
          git(c.root, c.gitEnv, "config", "remote.origin.promisor", "true");
        });
      },
    });
    const featHead = git(copy.root, copy.gitEnv, "rev-parse", "HEAD");
    const call = () =>
      checkoutRange(copy.gitEnv)(
        copy.root,
        {
          ref: "EX-654",
          repo: null,
          repo_dir: copy.root,
          base: copy.shas.parent,
          head: featHead,
          delta_from: null,
          evidence: ["checks:passed"],
          report: null,
          dirty: false,
          result: "clean",
        },
        copy.shas.base,
        () => undefined,
      );
    assert.throws(call, Defer);
    // Non-promisor negative control raises PyValueError instead of Defer.
    git(copy.root, copy.gitEnv, "config", "--unset", "remote.origin.promisor");
    assert.throws(call, PyValueError);
  }
});
