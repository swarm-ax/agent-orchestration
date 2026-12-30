// `orch_worktrees.landing_advice` (B5f): the settings `advicePlan` reads before any effect, and the
// git reads `landingAdvice` makes after the merge, which never defer.
import assert from "node:assert/strict";
import { test } from "node:test";

import { loadPolicy, parseYaml } from "../../../core/entry.ts";
import type { ExecOutcome, ExecRequest, Policy, PolicyFile, YamlMap } from "../../../core/entry.ts";
import { Defer } from "../../review/report-text.ts";
import type { LandArgs } from "../command.ts";
import { advicePlan, INSPECT, landingAdvice } from "./entry.ts";
import type { AdvicePlan, AdvicePorts, LocalGitPorts } from "./entry.ts";

const A: LandArgs = { adapter: "/opt/adapter", repo: null };
const GITHUB: LandArgs = { ...A, adapter: "github" };
const H = "2b".repeat(20);

const yaml = (text: string) => parseYaml(text) as YamlMap;
const policy = (files: Partial<Record<PolicyFile, string>>): Policy =>
  loadPolicy("repo", (file) => {
    const text = files[file];
    if (text === "unreadable") throw new Error("EACCES");
    return text === undefined ? undefined : new TextEncoder().encode(text);
  });

function ports(assets: string | (() => YamlMap), files: Partial<Record<PolicyFile, string>> = {}) {
  const dirs: string[] = [];
  const advice: AdvicePorts = {
    assets: typeof assets === "string" ? () => yaml(assets) : assets,
    policy: (dir) => (dirs.push(dir), policy(files)),
    repoDir: (directory) => (directory === "." ? "/repo" : `/top/${directory}`),
    assetsFile: () => "/assets.yaml",
  };
  return { advice, dirs };
}

const plan = (assets: string, a: LandArgs = A, files = {}) => {
  try {
    return advicePlan(ports(assets, files).advice, a);
  } catch (error) {
    return error instanceof Defer ? "defer" : error;
  }
};

void test("the advice reads retire before any effect, as options() does", () => {
  const repo = { repoDir: "/repo" };
  const rows: [string, AdvicePlan | "defer"][] = [
    ["", repo],
    ["preferences: 3", repo],
    ["preferences:\n  worktrees:", repo],
    ["preferences:\n  worktrees: {}", repo],
    ["preferences:\n  worktrees:\n    retire: advise", repo],
    ["preferences:\n  worktrees:\n    retire: auto", repo],
    ["preferences:\n  worktrees:\n    retire: off", { text: "" }],
    ["preferences:\n  worktrees: {retire: 'off'}", { text: "" }],
    ["preferences:\n  worktrees:\n    retire: never", { text: INSPECT }],
    ["preferences:\n  worktrees:\n    retire:", { text: INSPECT }],
    ["preferences:\n  worktrees: [retire]", { text: INSPECT }],
    ["preferences:\n  worktrees: off", { text: INSPECT }],
    ["preferences:\n  worktrees:\n    retire: off\n    idle: 3", { text: INSPECT }],
    // Python checks retire before the hours, which it reads as ints.
    ["preferences:\n  worktrees:\n    retire: never\n    min_idle_hours: 2", { text: INSPECT }],
    ["preferences:\n  worktrees:\n    min_idle_hours: 2", "defer"],
    ["preferences:\n  worktrees:\n    retire: off\n    advise_over: 2.0", "defer"],
    ["harnesses: {}", "defer"],
  ];
  for (const [assets, expected] of rows) assert.deepEqual(plan(assets), expected, assets);
});

void test("duplicate provider IDs refuse advice before policy is read", () => {
  const { advice, dirs } = ports("providers:\n  - id: a\n  - id: A");
  assert.throws(() => advicePlan(advice, A), {
    name: "TypeError",
    message:
      "reviewer selection: duplicate provider ID A\naction: merge the provider entries in assets.yaml and keep the most restrictive quota state",
  });
  assert.deepEqual(dirs, []);
});

void test("retire: auto under GitHub plans the retirement instead of deferring", () => {
  const auto = "preferences:\n  worktrees:\n    retire: auto";
  const retiring = { repoDir: "/repo", assetsFile: "/assets.yaml" };
  assert.deepEqual(plan(auto, GITHUB), retiring);
  assert.deepEqual(plan(`${auto}\n    min_idle_hours: 2`, GITHUB), retiring);
  assert.deepEqual(plan(auto), { repoDir: "/repo" });
  assert.deepEqual(plan("preferences:\n  worktrees:\n    retire: off", GITHUB), { text: "" });
  assert.deepEqual(plan("", GITHUB), { repoDir: "/repo" });
});

void test("the assets Python cannot read and a policy that cannot be read defer", () => {
  const unreadable = () => {
    throw new Error("EACCES");
  };
  assert.throws(() => advicePlan(ports(unreadable).advice, A), Defer);
  assert.equal(plan("", A, { "AGENTS.md": "unreadable" }), "defer");
  const other = { "AGENTS.md": "## Orchestration\n- Review: cross-family\n" };
  assert.deepEqual(plan("", A, other), { repoDir: "/repo" });
  // The checkout is `_default_repo_dir(a.repo or ".")`, whose policy decides.
  const run = ports("", other);
  assert.deepEqual(advicePlan(run.advice, { ...A, repo: "co" }), { repoDir: "/top/co" });
  assert.deepEqual(run.dirs, ["/top/co"]);
});

/** Git that answers `for-each-ref` and `worktree list` with `refs` and `list`, as bytes. */
function git(refs: Uint8Array | string | null, list: Uint8Array | string | null = "") {
  const requests: ExecRequest[] = [];
  const bytes = (out: Uint8Array | string) =>
    typeof out === "string" ? new TextEncoder().encode(out) : out;
  const exec = (request: ExecRequest): ExecOutcome => {
    requests.push(request);
    const out = request.args[0] === "for-each-ref" ? refs : list;
    if (out === null) return { kind: "exit", status: 128, stdout: bytes(""), stderr: bytes("x") };
    return { kind: "exit", status: 0, stdout: bytes(out), stderr: bytes("") };
  };
  const env = { PATH: "/bin" };
  const run: LocalGitPorts = { exec, env, clock: () => 0, gitDeadline: null, platform: "linux" };
  return { run, requests };
}

const MAIN = "worktree /repo\0HEAD 1a\0branch refs/heads/main\0\0";
const linked = (branch: string) => `${MAIN}worktree /wt\0HEAD 2b\0branch refs/heads/${branch}\0\0`;
const advise = (branch: string, github = "") =>
  `; from another checkout of the repository run orch worktrees --retire --branch ${branch}${github}`;

void test("after the merge the advice only reads git, and every failure is the inspect text", () => {
  const where = { repoDir: "/repo" };
  const say = (refs: Uint8Array | string | null, list: Uint8Array | string | null, a = A) =>
    landingAdvice(git(refs, list).run, where, a, H);
  assert.equal(landingAdvice(git(null).run, { text: "" }, A, H), "");
  assert.equal(say("feat\n", linked("feat")), advise("feat"));
  assert.equal(say("feat\n", linked("feat"), GITHUB), advise("feat", " --adapter github"));
  assert.equal(say("a'b\n", linked("a'b")), advise(`'a'"'"'b'`));
  assert.equal(say(null, ""), INSPECT);
  assert.equal(say("feat\n", null), INSPECT);
  assert.equal(say("", linked("feat")), "");
  assert.equal(say("feat\nsolo\n", linked("feat")), "");
  // Python's splitlines splits on U+2028; its strip trims Unicode spaces.
  assert.equal(say("x\u2028y\n", linked("x\u2028y")), "");
  assert.equal(say("\u3000feat\n", linked("feat")), advise("feat"));
  // Only a linked worktree counts; the first record is the main one.
  assert.equal(say("main\n", MAIN), "");
  // A byte that is not UTF-8 fails Python's encode; a real U+FFFD is text.
  const raw = Uint8Array.from([0x78, 0xff, 0x0a]);
  assert.equal(say(raw, linked("x\ufffd")), INSPECT);
  assert.equal(say("x\ufffd\n", linked("x\ufffd")), advise("'x\ufffd'"));
  const other = new TextEncoder().encode(linked("x"));
  const bad = Uint8Array.from([...other.slice(0, -2), 0xff, 0, 0]);
  assert.equal(say("x\ufffd\n", bad), "");
  const { run, requests } = git("feat\n", linked("feat"));
  landingAdvice(run, where, A, H);
  assert.deepEqual(
    requests.map((request) => [request.args, request.cwd, request.timeoutMs]),
    [
      [
        ["for-each-ref", "--format=%(refname:short)", "--points-at", H, "refs/heads/"],
        "/repo",
        2000,
      ],
      [["worktree", "list", "--porcelain", "-z"], "/repo", 2000],
    ],
  );
  assert.ok(requests.every((request) => request.env["GIT_OPTIONAL_LOCKS"] === "0"));
});

const field = (retire: string) => ({
  "AGENTS.md": `## Orchestration\n- Worktrees: {"retire":"${retire}"}\n`,
});

void test("land-check: an assets retire: off is never re-enabled by AGENTS.md", () => {
  const off = "preferences:\n  worktrees:\n    retire: off";
  for (const retire of ["auto", "advise"])
    for (const a of [A, GITHUB])
      assert.deepEqual(
        plan(off, a, field(retire)),
        { text: "" },
        `${retire} ${String(a["adapter"])}`,
      );
});

void test("land-check: the repository Worktrees field turns retirement on or off", () => {
  const retiring = { repoDir: "/repo", assetsFile: "/assets.yaml" };
  assert.deepEqual(plan("", GITHUB, field("auto")), retiring);
  assert.deepEqual(plan("", GITHUB, field("off")), { text: "" });
});
