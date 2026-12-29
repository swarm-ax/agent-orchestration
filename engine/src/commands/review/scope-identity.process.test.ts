// Differential checks for receipt identity across ranges and fetch authorities.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";

import { tree } from "../../slice-router/host-shape/tree.ts";
import { runScopeCommand } from "./scope-cli.ts";
import { recordScope } from "./scope-store.ts";

const scripts = resolve(import.meta.dirname, "../../../../skills/agent-orchestration/scripts");
const box = mkdtempSync(join(tmpdir(), "ao-scope-identity-"));
after(() => rmSync(box, { recursive: true, force: true }));
const home = join(box, "home");
mkdirSync(home);
const env = {
  PATH: process.env.PATH ?? "",
  HOME: home,
  XDG_STATE_HOME: join(home, "state"),
  AO_HOST_ID: "fixture",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "f",
  GIT_AUTHOR_EMAIL: "f@example.invalid",
  GIT_COMMITTER_NAME: "f",
  GIT_COMMITTER_EMAIL: "f@example.invalid",
};
const DRIVER = String.raw`
import contextlib, io, json, sys, uuid
sys.path.insert(0, sys.argv[1])
uuid.uuid4 = lambda: uuid.UUID(hex=sys.argv[3])
import orch
out = io.StringIO()
with contextlib.redirect_stdout(out):
    code = orch.main(json.loads(sys.argv[2]))
sys.stdout.write(json.dumps([code, out.getvalue()]))
`;

let count = 0;
function seeded(history: Row[]): string {
  const path = join(box, String(count++) + ".jsonl");
  writeFileSync(path, history.map((row) => JSON.stringify(row) + "\n").join(""));
  return path;
}
type Row = Record<string, unknown>;
const rows = (path: string): Row[] =>
  readFileSync(path, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Row);

function fixture(folder: string) {
  const dir = join(box, folder, "widget");
  mkdirSync(dir, { recursive: true });
  const g = (...args: string[]) =>
    execFileSync("git", args, { cwd: dir, env, encoding: "utf8" }).trim();
  g("init", "-q", "-b", "main", "--template=");
  const commit = (name: string) => {
    g("commit", "-q", "--allow-empty", "-m", name);
    return g("rev-parse", "HEAD");
  };
  mkdirSync(join(dir, ".agents"));
  writeFileSync(join(dir, ".agents/orchestration.md"), "- Repo-name: example\n");
  g("add", ".agents");
  const start = commit("base");
  const middle = commit("first");
  commit("head");
  const source = "forge.example/team/example";
  const ref = source + "#7";
  g("remote", "add", "origin", "git@forge.example:team/example.git");
  const compare = (
    label: string,
    history: Row[],
    from = start,
    full = false,
    deferred?: 0 | 3 | string,
    missing = false,
  ) => {
    const parent = join(box, "absent");
    const path = missing ? join(parent, "nested", "ledger.jsonl") : seeded(history);
    const before = missing ? Buffer.alloc(0) : readFileSync(path);
    const argv = [
      "--repo",
      dir,
      "--base",
      from,
      "--ref",
      label,
      "--ledger",
      path,
      "--now",
      "2026-12-01T00:00:00Z",
      "--author-role",
      "orchestrator",
      "--author",
      "claude:claude-opus-5-5@high",
      ...(full ? ["--full"] : []),
    ];
    const snapshot = deferred === undefined ? undefined : tree(box);
    const result = runScopeCommand(Object.freeze(argv), {
      cwd: box,
      env: { ...env, AO_ALLOW_PYTHON: "0" },
    });
    if (deferred !== undefined) assert.deepEqual(tree(box), snapshot, label);
    const actual = readFileSync(path);
    const written = rows(path).slice(history.length);
    if (missing) rmSync(parent, { recursive: true });
    else writeFileSync(path, before);
    // Give Python the UUID already drawn by the native writer. Compare the entire file, including key order.
    const key = written[0]?.idempotency_key ?? "0".repeat(32);
    assert.ok(typeof key === "string");
    const py = spawnSync(
      "python3",
      ["-c", DRIVER, scripts, JSON.stringify(["scope", ...argv]), key],
      {
        cwd: box,
        env: { ...env, AO_ENGINE: "python" },
        encoding: "utf8",
      },
    );
    assert.equal(py.status, 0, py.stderr);
    if (deferred !== undefined) {
      assert.deepEqual(result, { status: "defer", reason: "scope receipt identity" }, label);
      assert.equal(py.stderr, "");
      const [code, out] = JSON.parse(py.stdout) as [number, string];
      assert.equal(code, typeof deferred === "string" ? 0 : deferred, out);
      if (typeof deferred === "string") assert.ok(out.includes("candidates: " + deferred), out);
      assert.deepEqual(actual, before);
      if (code === 3) assert.deepEqual(readFileSync(path), before);
      else {
        const appended = rows(path).slice(history.length);
        assert.equal(appended.length, 1);
        if (label === "#7") {
          assert.ok(out.includes("current=distinct shadow=unresolved"), out);
          assert.deepEqual(appended[0]?.ref_shadow, [
            { reader: "scope", current: "distinct", shadow: "unresolved" },
          ]);
        }
      }
      return written;
    }
    assert.equal(result.status, "handled", label + JSON.stringify(result));
    assert.deepEqual([result.exitCode, result.stdout], JSON.parse(py.stdout), label);
    assert.equal(result.stderr, py.stderr);
    assert.equal(actual.toString(), readFileSync(path, "utf8"), label);
    return written;
  };
  return { dir, g, start, middle, ref, compare };
}

void test("scope distinguishes fetch authorities and preserves unknown-kind evidence byte for byte", () => {
  const { dir, g, start, middle, ref, compare } = fixture("identity");
  const [first] = compare(ref, []);
  assert.ok(first);
  const old = { ...first, head: middle };
  const review = {
    ...old,
    event: "review-round",
    result: "clean",
    ref_shadow: [{ reader: "checkout", current: "same", shadow: "unresolved" }],
  };
  const [next] = compare(ref, [old, review]);
  assert.ok(next);
  compare(ref, [old, review, next], middle);
  compare(ref, [review], middle);
  compare(ref, [first]);
  compare(ref, [{ ...first, effort: "low" }]);
  compare(ref, [first, { ...first }]);
  compare(ref, [first, { ...first, ts: "2026-11-01T00:00:00+00:00" }]);
  compare(ref, [first, { ...first, ref_shadow: next.ref_shadow }]);
  compare(ref, [], start, true);
  compare(ref, [old], start, true);
  compare("#", [], start, true);
  compare("foo#", [], start, true);
  const gh = "github.com/team/example#7";
  g("remote", "set-url", "origin", "git@github.com:TEAM/EXAMPLE.git");
  const [github] = compare(gh, [first, review]);
  assert.ok(github);
  const alt = { ...github, ref: "team/example#7" };
  compare(gh, [alt, alt]);
  compare(gh, [alt, github]);
  compare(gh, [alt, { ...alt, effort: "low" }]);
  g("remote", "set-url", "origin", "ssh://git@ssh.github.com:443/TEAM/EXAMPLE.git");
  compare(gh, [first, review], middle);
  g("remote", "set-url", "origin", "https://gitlab.example.com/team/example.git");
  compare("gitlab.example.com/team/example#7", [first, review, github]);
  const foreign = (authority: string, path: string, item = "7") => ({
    ...first,
    ref: `${authority}/${path}#${item}`,
    ref_identity: {
      version: 1,
      kind: authority === "github.com" ? "pr" : "unknown",
      authority,
      repo_path: path,
      item_id: item,
      proof: { fetch: `${authority}/${path}` },
    },
  });
  for (const row of [
    { ...first, event: "select" },
    { ...first, repo: "other" },
    foreign("github.com", "Team/Example"),
    foreign("forge.example", "team/example", "07"),
    foreign("intranet", "team/example"),
    foreign("forge.example", "example"),
    { ...first, event: "identity-correction" },
    { event: "identity-correction", ref: "unrelated", ref_identity: { item_id: "9" } },
    { ...first, ref: gh },
    {
      ...first,
      ref_identity: { ...(first.ref_identity as Row), proof: { fetch: "github.com/team/example" } },
    },
  ]) {
    const path = seeded([row]);
    const before = tree(box);
    const argv = Object.freeze([
      "--ref",
      "gitlab.example.com/team/example#7",
      "--base",
      start,
      "--ledger",
      path,
      "--author-role",
      "orchestrator",
      "--author",
      "claude:claude-opus-5-5@high",
    ]);
    assert.deepEqual(runScopeCommand(argv, { cwd: dir, env }), {
      status: "defer",
      reason: "scope receipt identity",
    });
    assert.deepEqual(tree(box), before);
  }

  compare(
    "gitlab.example.com/team/example#7",
    [foreign("gitlab.example.com", "team/other")],
    start,
    false,
    3,
  );
  compare("#7", [github], start, false, 0);
  const [padded] = compare("x/y#07", []);
  assert.ok(padded);
  compare("x/y#07", [{ ...padded, effort: "low" }], start, true, 0);
});

void test("scope --full retries only the remotes matching the claim or literal project", () => {
  const { g, middle, compare } = fixture("retry");
  const retry = (label: string) => {
    const [earlier] = compare(label, []);
    assert.ok(earlier);
    compare(label, [earlier], middle, true);
  };
  g("remote", "set-url", "origin", "git@github.com:o/example.git");
  for (const label of ["example#7", "o-example#7", "O-EXAMPLE#7", "x/y#7"]) retry(label);
  g("remote", "add", "second", "https://forge.example/o/example.git");
  for (const label of ["forge.example-o-example#7", "o/example#7", "example#7"]) retry(label);
  g("remote", "remove", "second");
  g("remote", "set-url", "origin", "ssh://git@gitlab.com:2222/g/sub/example.git");
  for (const label of ["example#7", "g-sub-example#7", "G-sub-example#7"]) retry(label);
  g("remote", "set-url", "origin", "https://gitlab.com/g/sub/other.git");
  retry("example#7");
  retry("other#7");
  retry("#");
  retry("a".repeat(200) + "/b#7");
  const [claim] = compare("x/y#7", []);
  assert.ok(claim);
  compare(
    "x/y#7",
    [{ ...claim, ref_shadow: [{ reader: "scope", current: "same", shadow: "unresolved" }] }],
    middle,
    true,
  );
});

void test("scope defers ambiguous full retries before creating locks", () => {
  const { g, start, compare } = fixture("flat");
  g("remote", "set-url", "origin", "git@github.com:o/example.git");
  const pr = "github.com/o/example#7";
  for (const [label, candidate] of [
    ["https:-github.com-o-example-pull-7", pr],
    ["https:-github.com-o-example-pull-7-files", pr],
    ["https:-github.com-o-example-issues-7", "https://github.com/o/example/issues/7"],
    ["https:-github.com-x-y-pull-7", "none"],
    ["http:-github.com-o-example-pull-7", pr],
    ["o/example.git.git#7", pr],
  ] as const)
    compare(label, [], start, true, candidate);
  compare("https:-github.com-o-example-pull-7", []);
  for (const route of ["issues", "pull", "pulls", "pull-requests", "merge_requests"]) {
    g("remote", "set-url", "origin", `https://gitlab.com/g/${route}/example.git`);
    compare(`g/${route}/example#7`, [], start, true, "none (unsupported nonnumeric item ID");
  }
});

void test("scope creates missing ledger parents and matches a one-segment forge path", () => {
  const { g, start, ref, compare } = fixture("nested");
  compare(ref, [], start, false, undefined, true);
  g("remote", "set-url", "origin", "https://forge.example/example.git");
  compare("FORGE.example/example#7", [], start, true);
});

for (const event of ["select", "complete"])
  void test(`scope distinguishes unrelated legacy ${event} rows from possible witnesses`, () => {
    const { g, start, compare } = fixture("legacy-" + event);
    g("remote", "set-url", "origin", "https://github.com/team/example.git");
    const label = "github.com/team/example#7";
    const row = { event, repo: "example", findings: event === "complete" ? 2 : null };
    compare(label, [row]);
    compare(label, [{ ...row, ref: "docs-cleanup" }]);
    compare(label, [{ ...row, repo: "other", ref: "docs-cleanup" }]);
    compare(label, [{ ...row, ref: "x".repeat(64) }]);
    compare(label, [{ ...row, ref: null }]);
    compare(label, [{ ...row, ref: label }]);
    for (const patch of [
      { ref: "team/example#7" },
      { ref: "PR-007" },
      { ref: "github.com-team-example#7" },
      { ref: "https:-github.com-team-example-pull-7" },
      { ref: "x".repeat(63) + "7" },
      { ref: null, ref_identity: { item_id: "7" } },
      { ref: "docs-cleanup", ref_identity: { item_id: "7" } },
      { linked_issues: [label] },
      { parent_row_id: "other" },
      { ref: "docs-7", base: start },
      { ref: "docs-7", pinned: true },
      { ref: "docs-7", ref_shadow: [] },
      { ref: "docs-7", findings: ["blocking"] },
    ])
      compare(label, [{ ...row, ...patch }], start, false, 0);
  });

void test("scope ignores a reviewed plan only on a different merge base", () => {
  const { g, start, middle, compare } = fixture("plan-chain");
  g("remote", "set-url", "origin", "https://github.com/team/example.git");
  const label = "github.com/team/example#7";
  const [work] = compare("topic", []);
  assert.ok(work);
  const review = { ...work, event: "review-round", result: "clean" };
  compare(label, [work, review], middle);
  compare(label, [work, review]);
  compare(label, [{ ...work, base: start.toUpperCase() }, review]);
  compare(label, [work, review, { ...work, base: middle }, { ...review, base: middle }], middle);
  compare(label, [{ ...work, head: middle }, review]);

  g("switch", "-q", "--detach", start);
  g("commit", "-q", "--allow-empty", "-m", "independent reviewed head");
  const independent = g("rev-parse", "HEAD");
  g("switch", "-q", "main");
  const written = compare(label, [
    { ...work, head: independent },
    { ...review, head: independent },
  ]);
  assert.equal(written.length, 1);

  const missing = "f".repeat(40);
  compare(
    label,
    [
      { ...work, head: missing },
      { ...review, head: missing },
    ],
    start,
    false,
    0,
  );
});

void test("scope defers if a late reviewed plan needs ancestry under the lock", () => {
  const { dir, g, start, middle, compare } = fixture("late-plan-ancestry");
  g("remote", "set-url", "origin", "https://github.com/team/example.git");
  const [work] = compare("topic", []);
  assert.ok(work);
  const review = { ...work, event: "review-round", result: "clean" };
  const input = [{ ...work, head: middle }, review]
    .map((row) => JSON.stringify(row) + "\n")
    .join("");
  const path = seeded([]);
  const result = recordScope(
    path,
    { map: new Map(), text: "" },
    { cwd: dir, env },
    {
      event: "implementation",
      repo: "example",
      ref: "github.com/team/example#7",
      base: start,
      head: g("rev-parse", "HEAD"),
      role: "orchestrator",
      provider: "claude",
      model: "claude-opus-5-5",
      effort: "high",
      family: "anthropic",
    },
    "2026-12-01T00:00:00Z",
    [],
    {
      lock(name, runLocked) {
        if (name.endsWith(".reviews.lock.sqlite")) writeFileSync(path, input);
        return runLocked();
      },
    },
  );
  assert.deepEqual(result, { status: "defer", reason: "scope receipt identity" });
  assert.equal(readFileSync(path, "utf8"), input);
});

void test("scope keeps uncertain local rows on the effective base fail closed", () => {
  const { g, start, middle, compare } = fixture("plan-bad");
  g("remote", "set-url", "origin", "https://github.com/team/example.git");
  const label = "github.com/team/example#7";
  const [work] = compare("topic", []);
  assert.ok(work);
  const review = { ...work, event: "review-round", result: "clean" };
  compare(label, [{ ...work, ref: "PR-007" }], middle, false, 0);
  for (const row of [
    { ...work, ref: "other" },
    { ...review, ref: "other" },
  ]) {
    compare(label, [row], middle);
    compare(label, [row], start, false, 0);
    compare(label, [{ ...row, base: start.toUpperCase() }], start, false, 0);
    compare(label, [{ ...row, base: "invalid" }], middle, false, 0);
  }
});

for (const host of ["github.com", "forge.example"]) {
  for (const route of ["pull", "issues"]) {
    void test(`scope plan boundary for ${host}/${route} matches Python across ranges`, () => {
      const { g, middle, compare } = fixture(`${host}-${route}`);
      g("remote", "set-url", "origin", `https://${host}/team/example.git`);
      const url = `https://${host}/team/example/${route}/7`;
      g("switch", "-q", "--detach", middle);
      const [earlier] = compare(url, []);
      g("switch", "-q", "main");
      const [same] = compare(url, [], middle);
      const [work] = compare("topic", [], middle);
      assert.ok(earlier && same && work);
      const review = { ...work, event: "review-round", result: "clean" };
      for (const receipt of [earlier, same]) {
        const written = compare(url, [receipt, work, review], middle);
        if (host !== "github.com" && route === "issues") assert.deepEqual(written, []);
      }
    });
  }
}
