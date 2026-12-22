// Differential tests on real repositories: the Python helpers in orch_review_rounds,
// orch_gate_target, orch_risk_paths and orch_scope are the reference.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { gitEnv, loadPolicy } from "../../core/entry.ts";
import type { PolicyFile } from "../../core/entry.ts";
import { spawnExec } from "../../core/git-node.ts";
import {
  changedPaths,
  classifyHighRisk,
  highRiskRules,
  reviewCommit,
  reviewGit,
  runScope,
  uniqueMergeBase,
} from "./entry.ts";
import type { Git, ScopeRequest } from "./entry.ts";

const root = resolve(fileURLToPath(new URL("../../../../", import.meta.url)));
const reference = String.raw`
import contextlib, io, json, sys
sys.path.insert(0, "skills/agent-orchestration/scripts")
import orch
risk = orch._sibling_module("orch_risk_paths")
target = orch._sibling_module("orch_gate_target")

def run(op):
    kind, repo, *args = op
    if kind == "commit":
        return orch._review_commit(repo, args[0])
    if kind == "merge_base":
        return target.merge_base(orch, repo, *args)
    if kind == "rules":
        return orch._load_repo_policy(repo, check_fs=False)["parsed"].get("High risk", [])
    if kind == "risk":
        rules, _, _ = orch._parse_high_risk_field(args[0], None, check_fs=False)
        try:
            return risk.diff_matches(orch, repo, risk.risk_path_matcher(orch, {"High risk": rules}), args[1], args[2])
        except risk.UnclassifiedDiff as exc:
            return type(exc).__name__
    out = io.StringIO()
    with contextlib.redirect_stdout(out):
        code = orch.main(["scope", "--repo", repo, *args])
    return [code, out.getvalue().splitlines()]

print(json.dumps([run(op) for op in json.load(sys.stdin)]))
`;

type Op = readonly unknown[];

function python(ops: readonly Op[], env: Record<string, string>): unknown[] {
  const result = spawnSync("python3", ["-c", reference], {
    cwd: root,
    encoding: "utf8",
    env: { ...env, PYTHONIOENCODING: "utf-8" },
    input: JSON.stringify(ops),
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout) as unknown[];
}

function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), "review-refs-"));
  const home = join(dir, "home");
  mkdirSync(home);
  const env = {
    ...gitEnv(process.env),
    HOME: home,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    AO_NO_DAEMON: "1",
  };
  const repo = join(dir, "repo");
  mkdirSync(repo);
  const git = reviewGit(spawnExec, { cwd: repo, env });
  const raw = (...args: string[]) => {
    const identity = ["-c", "user.name=t", "-c", "user.email=t@example.invalid"];
    const result = spawnSync("git", [...identity, ...args], { cwd: repo, encoding: "utf8", env });
    assert.equal(result.status, 0, `${args.join(" ")}: ${result.stderr}`);
    return result.stdout.trim();
  };
  const put = (path: string | Buffer, text = "1\n") => {
    if (typeof path !== "string") {
      writeFileSync(Buffer.concat([Buffer.from(`${repo}/`), path]), text);
      return;
    }
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), text);
  };
  const commit = (message: string, stage = true) => {
    if (stage) raw("add", "-A");
    raw("commit", "-q", "-m", message);
    return raw("rev-parse", "HEAD");
  };
  return { dir, env, repo, git, raw, put, commit };
}

void test("resolves commits and merge bases like Python, ignoring replace refs", () => {
  const box = sandbox();
  try {
    box.raw("init", "-q", "-b", "main");
    box.put("a.txt");
    const a = box.commit("a");
    box.raw("tag", "-a", "v1", "-m", "annotated");
    const tag = box.raw("rev-parse", "v1");
    box.raw("branch", "y");
    box.put("x.txt");
    const x1 = box.commit("x1");
    box.raw("switch", "-q", "y");
    box.put("y.txt");
    const y1 = box.commit("y1");
    box.raw("merge", "-q", "--no-edit", "main");
    const y2 = box.raw("rev-parse", "HEAD");
    box.raw("switch", "-q", "main");
    box.raw("merge", "-q", "--no-edit", y1);
    const x2 = box.raw("rev-parse", "HEAD");
    // A replaced tag object reads as a commit, and a replaced x1 reports y1's parents.
    box.raw("replace", "-f", tag, x1);
    box.raw("replace", x1, y1);
    const plain = spawnSync("git", ["rev-parse", "--verify", `${tag}^{commit}`], {
      cwd: box.repo,
      encoding: "utf8",
      env: box.env,
    });
    assert.equal(plain.stdout.trim(), tag, "replace refs are active without the flag");
    const revisions = [
      "HEAD",
      a,
      a.toUpperCase(),
      a.slice(0, 7),
      tag,
      x1,
      "main",
      "v1",
      "-x",
      `${a}..HEAD`,
      "HEAD~0",
      "main@{0}",
      `${a}\n`,
      "f".repeat(40),
    ];
    const pairs: [string | undefined, string | undefined][] = [
      [x1, y1],
      [x2, y2],
      [a, x2],
      [x1, "missing"],
      ["", x1],
      [`--all`, x1],
      [a, undefined],
    ];
    const expected = python(
      [
        ...revisions.map((revision) => ["commit", box.repo, revision]),
        ...pairs.map(([left, right]) => ["merge_base", box.repo, left ?? null, right ?? null]),
      ],
      box.env,
    );
    const actual = [
      ...revisions.map((revision) => reviewCommit(box.git, revision) ?? null),
      ...pairs.map(([left, right]) => uniqueMergeBase(box.git, left, right) ?? null),
    ];
    assert.deepEqual(actual, expected);
    assert.equal(reviewCommit(box.git, tag), undefined);
    assert.equal(uniqueMergeBase(box.git, x2, y2), undefined, "criss-cross merges have two bases");
    assert.equal(uniqueMergeBase(box.git, x1, y1), a);
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

void test("reads the High risk rules of real policy files like the Python policy parser", () => {
  const repos = [
    ".",
    "tests/fixtures/happy-path-inputs/policy-globs",
    "tests/fixtures/behaviour/inputs/hooks",
    "tests/fixtures/behaviour/inputs/retro-automatic-risk",
  ].map((repo) => join(root, repo));
  const expected = python(
    repos.map((repo) => ["rules", repo]),
    gitEnv(process.env),
  );
  const read = (repo: string) => (file: PolicyFile) => {
    try {
      return readFileSync(join(repo, file));
    } catch {
      return undefined;
    }
  };
  const actual = repos.map((repo) =>
    highRiskRules(loadPolicy(repo, read(repo)).fields.get("High risk") ?? ""),
  );
  assert.deepEqual(actual, expected);
});

void test("classifies committed diffs like Python diff_matches", () => {
  const box = sandbox();
  try {
    box.raw("init", "-q", "-b", "main");
    box.put("README.md");
    box.put("sub.txt");
    const base = box.commit("base");
    const ranges: [string, string][] = [];
    const step = (message: string, change: () => void, stage = true) => {
      const before = box.raw("rev-parse", "HEAD");
      change();
      ranges.push([before, box.commit(message, stage)]);
    };
    step("readme", () => box.put("README.md", "2\n"));
    step("newline", () => box.put(".github/workflows/a\nb.yml"));
    step("carriage return", () => box.put(".github/workflows/c\rd.yml"));
    step("not utf-8", () => box.put(Buffer.from([0x62, 0x61, 0x64, 0xff, 0x2e, 0x74])));
    step("workflow", () => box.put(".github/workflows/ok.yml"));
    const gitlink = `160000,${base},vendor/lib`;
    step("gitlink", () => box.raw("update-index", "--add", "--cacheinfo", gitlink), false);
    // The workflow commit is replaced by the README commit; the classified diff must not follow it.
    const [parent, workflow] = ranges[4] ?? ["", ""];
    box.raw("replace", workflow, ranges[0]?.[1] ?? "");
    const replaced = spawnSync("git", ["diff", "--raw", "-z", parent, workflow, "--"], {
      cwd: box.repo,
      env: box.env,
    });
    assert.ok(!replaced.stdout.includes("ok.yml"), "replace refs are active without the flag");
    const rules = ".github/workflows/**; vendor/lib/**; bad*";
    const ops = [
      ...ranges,
      [base, ranges.at(-1)?.[1] ?? ""] as [string, string],
      ["-x", base] as [string, string],
    ];
    const expected = python(
      ops.map(([from, to]) => ["risk", box.repo, rules, from, to]),
      box.env,
    );
    const input = { rules: highRiskRules(rules) };
    const actual = ops.map(([from, to]) => {
      try {
        return classifyHighRisk(input, changedPaths(box.git, from, to)).risk === "high";
      } catch (error) {
        return error instanceof Error ? error.name : String(error);
      }
    });
    assert.deepEqual(actual, expected);
    const verdicts = [
      false,
      false,
      false,
      "UndecodablePath",
      true,
      true,
      "UndecodablePath",
      "UnclassifiedDiff",
    ];
    assert.deepEqual(expected, verdicts);
    assert.deepEqual(changedPaths(box.git, ...(ranges[2] ?? ["", ""])), [
      { path: ".github/workflows/c\nd.yml", gitlink: false },
    ]);
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

void test("reports scope like Python scope_cmd on real repositories", () => {
  const box = sandbox();
  const scope = (git: Git, request: ScopeRequest) =>
    runScope(git, (path) => readFileSync(join(box.repo, path)), request);
  try {
    box.raw("init", "-q", "-b", "main");
    box.put("src/app.py", "print(1)\n");
    box.put(".gitignore", "ignored/\n");
    box.commit("base");
    box.raw("switch", "-q", "-c", "feature");
    box.put("src/c.py");
    box.put("package.json", "{}\n");
    const committed = box.commit("work");
    box.put("src/s.py", "1\n2\n");
    box.raw("add", "src/s.py");
    box.put("src/app.py", "print(1)\nprint(3)\n");
    box.put("src/u.py", "x\ny\nz");
    box.put("ignored/skip.py", "nope\n");
    box.put("x.orig");
    box.put("img.png", "\x89PNG\0\0data\n\n");
    box.raw("mv", "src/c.py", "src/moved.py");
    const cases: [string[], ScopeRequest][] = [
      [["--base", "main", "--full"], { base: "main", expect: [], full: true }],
      [["--base", "main"], { base: "main", expect: [], full: false }],
      [
        ["--base", "main", "--expect", "src/**", "--max-files", "2", "--max-lines", "3", "--full"],
        { base: "main", expect: ["src/**"], maxFiles: 2, maxLines: 3, full: true },
      ],
      [
        ["--base", "main", "--head", committed, "--full"],
        { base: "main", head: committed, expect: [], full: true },
      ],
      [
        ["--base", "main", "--head", "HEAD"],
        { base: "main", head: "HEAD", expect: [], full: false },
      ],
      [
        ["--base", "main", "--head", committed.slice(0, 7)],
        { base: "main", head: committed.slice(0, 7), expect: [], full: false },
      ],
      [["--base", "origin/nope"], { base: "origin/nope", expect: [], full: false }],
      [["--base=--all"], { base: "--all", expect: [], full: false }],
      [["--base", "main@{0}", "--full"], { base: "main@{0}", expect: [], full: true }],
    ];
    const expected = python(
      cases.map(([argv]) => ["scope", box.repo, ...argv]),
      box.env,
    );
    const actual = cases.map(([, request]) => {
      const result = scope(box.git, request);
      return [result.code, result.lines];
    });
    assert.deepEqual(actual, expected);
    const plain = join(box.dir, "plain");
    mkdirSync(plain);
    const outside = reviewGit(spawnExec, {
      cwd: plain,
      env: { ...box.env, GIT_CEILING_DIRECTORIES: box.dir },
    });
    assert.deepEqual(scope(outside, { base: "main", expect: [], full: false }), {
      code: 1,
      lines: ["error: not a git repository", "action: run scope inside the target repo"],
    });
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

void test("rejects a criss-cross scope range where Python picks one merge base", () => {
  const box = sandbox();
  const read = (path: string) => readFileSync(join(box.repo, path));
  try {
    box.raw("init", "-q", "-b", "main");
    box.put("root.txt");
    box.commit("root");
    box.raw("switch", "-q", "-c", "side");
    box.put("b.txt");
    const b = box.commit("b");
    box.raw("switch", "-q", "main");
    box.put("a.txt");
    const a = box.commit("a");
    box.raw("merge", "-q", "--no-edit", b);
    const x = box.raw("rev-parse", "HEAD");
    box.raw("switch", "-q", "side");
    box.raw("merge", "-q", "--no-edit", a);
    const y = box.raw("rev-parse", "HEAD");
    const bases = box.raw("merge-base", "--all", x, y).split("\n");
    assert.deepEqual(bases.toSorted(), [a, b].toSorted());
    const legacy = python(
      [
        ["scope", box.repo, "--base", x, "--head", y],
        ["scope", box.repo, "--base", x],
      ],
      box.env,
    );
    assert.deepEqual(
      legacy.map((result) => (result as unknown[])[0]),
      [0, 0],
      "Python silently picks one merge base",
    );
    for (const head of [y, undefined])
      assert.deepEqual(runScope(box.git, read, { base: x, head, expect: [], full: false }), {
        code: 1,
        lines: [
          `error: ${x} and ${head ?? "HEAD"} have 2 merge-bases (criss-cross history)`,
          `action: rerun scope with --base set to one of: ${bases.join(", ")}`,
        ],
      });
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});
