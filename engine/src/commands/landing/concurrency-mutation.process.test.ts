import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { spawnExec, type Exec } from "../../core/entry.ts";
import { landCheckCmd } from "./entry-p9b.ts";
import * as gh from "./forge/landing-rows.test.ts";
import { appendRow, cleanRow, makeRepoFixture } from "./node-compositor-fixture.test.ts";

const target = "github.com/org/demo#7";
function fixture(t: TestContext) {
  const f = makeRepoFixture("## Orchestration\n- Repo-name: demo\n- Merge-queue: on\n");
  t.after(() => fs.rmSync(f.dir, { recursive: true, force: true }));
  const ledger = join(f.dir, "state/ledger.jsonl");
  const adapter = join(f.dir, "adapter");
  fs.writeFileSync(adapter, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.org", ...args], {
      cwd: f.repo,
      env: f.env,
      encoding: "utf8",
    }).trim();
  const row = cleanRow(target, f.base, f.head, "initial");
  appendRow(ledger, row);
  const range = {
    repo: "github.com/org/demo",
    target,
    head: f.head,
    base: f.base,
    base_ref: "main",
    merge_queue: true,
    draft: false,
  };
  const args = [
    "--ref",
    target,
    "--target",
    target,
    "--risk",
    "low",
    "--repo-dir",
    f.repo,
    "--assets",
    f.assets,
    "--ledger",
    ledger,
  ];
  const env = {
    ...f.env,
    AO_WAIT_CHECKS_BASE_SECONDS: "0.005",
    AO_WAIT_CHECKS_BUDGET_SECONDS: "10",
  };
  const mutations: string[] = [];
  const run = (
    exec: Exec,
    extra = ["--adapter", adapter, "--operation", "merge", "--wait-checks"],
  ) => landCheckCmd([...args, ...extra], { cwd: f.repo, env, exec, probe: () => "runs" });
  return { ...f, ledger, adapter, git, row, range, run, mutations };
}
type Fixture = ReturnType<typeof fixture>;
function waiting(f: Fixture, change: () => gh.Json, wait = true) {
  let reads = 0;
  const result = f.run((req) => {
    if (req.file !== f.adapter) return spawnExec(req);
    const { operation } = JSON.parse(Buffer.from(req.input).toString()) as { operation: string };
    if (operation === "read") {
      reads++;
      const checks = [
        { name: "CI", required: true, status: wait && reads === 2 ? "pending" : "success" },
      ];
      return gh.ok({ ...f.range, checks, ...(reads === (wait ? 3 : 2) ? change() : {}) });
    }
    if (operation === "status") return gh.ok({ status: "not admitted" });
    f.mutations.push(operation);
    return gh.ok({});
  });
  assert.equal(reads, wait ? 3 : 2, JSON.stringify(result));
  return result;
}
function expectResult(
  f: Fixture,
  result: ReturnType<typeof landCheckCmd>,
  code: number,
  mutations = code === 0 ? 1 : 0,
) {
  assert.deepEqual(f.mutations, Array<string>(mutations).fill("queue"), JSON.stringify(result));
  assert.equal(result.status, "handled", JSON.stringify(result));
  assert.equal(result.exitCode, code, result.stdout);
  return result.stdout;
}
function atEnqueue(f: Fixture, change: () => void) {
  let injected = false;
  const result = github(f, (n) => {
    if (n === 3) {
      injected = true;
      change();
    }
    return {};
  });
  assert.ok(injected, JSON.stringify(result));
  return result;
}

const identity = "identity evidence changed before admission";
for (const noise of ["providers", "AGENTS.md", "branch", "updated", "followups"]) {
  // "branch" drops a sibling's branch section from .git/config, which no landing input reads.
  const ignored = noise === "updated" || noise === "followups" || noise === "branch";
  for (const phase of ["wait-checks", "beforeMutate"]) {
    void test(phase + (ignored ? " ignores " : " holds on ") + noise, (t) => {
      const f = fixture(t);
      if (noise === "branch") f.git("branch", "--track", "sibling", "origin/main");
      const change = () => {
        if (noise === "updated") fs.appendFileSync(f.assets, "updated: 2026-12-25\n");
        if (noise === "followups") fs.appendFileSync(f.assets, "followups: []\n");
        if (noise === "providers")
          fs.appendFileSync(f.assets, "providers:\n  example:\n    quota: 0\n");
        if (noise === "AGENTS.md") fs.appendFileSync(join(f.repo, noise), "\nLocal notes\n");
        if (noise === "branch") f.git("branch", "-D", "sibling");
        return {};
      };
      const result = phase === "wait-checks" ? waiting(f, change) : atEnqueue(f, change);
      if (ignored) expectResult(f, result, 0);
      else assert.ok(expectResult(f, result, 3).includes(identity));
    });
  }
}

function github(
  f: Fixture,
  onSnapshot: (n: number) => gh.Json,
  outcome: "success" | "timeout" | "rejected" = "success",
) {
  let snapshots = 0;
  const oid = f.git("rev-parse", f.base + ":AGENTS.md");
  const result = f.run(
    (req) => {
      if (req.file !== "gh") return spawnExec(req);
      const query = req.args.join(" ");
      if (query.includes("mergeQueue(branch"))
        return gh.ok({ data: { repository: { mergeQueue: { id: "Q" } } } });
      if (query.includes("enqueuePullRequest")) {
        f.mutations.push("queue");
        if (outcome === "rejected") return gh.ok({ errors: [{ message: "queue disabled" }] });
        return outcome === "timeout" ? { kind: "timeout" } : gh.ok(gh.queued());
      }
      if (query.includes("/pulls/"))
        return gh.ok(
          gh.pull({ head: { sha: f.head } }, { sha: f.base, repo: { full_name: "org/demo" } }),
        );
      if (query.includes("/git/ref/"))
        return gh.ok(gh.ref({ object: { type: "commit", sha: f.base } }));
      assert.ok(query.includes("graphql"));
      const contexts = {
        nodes: [gh.check("SUCCESS")],
        pageInfo: { hasNextPage: false, endCursor: null },
      };
      return gh.ok(
        gh.snapshot(
          {
            closed: false,
            headRefOid: f.head,
            commits: { nodes: [{ commit: { oid: f.head, statusCheckRollup: { contexts } } }] },
            closingIssuesReferences: {
              nodes: [],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
          {
            baseRef: { target: { oid: f.base } },
            orchestrationBlob: null,
            agentsBlob: { __typename: "Blob", oid },
            ...onSnapshot(++snapshots),
          },
        ),
      );
    },
    ["--adapter", "github", "--operation", "merge", "--wait-checks"],
  );
  assert.ok(snapshots >= 1, JSON.stringify(result));
  return result;
}
void test("github stable", (t) => {
  const f = fixture(t);
  expectResult(
    f,
    github(f, () => ({})),
    0,
  );
});

void test("provider write before first execution recheck holds", (t) => {
  const f = fixture(t);
  const stdout = expectResult(
    f,
    waiting(
      f,
      () => {
        fs.appendFileSync(f.assets, "providers: {}\n");
        return {};
      },
      false,
    ),
    3,
  );
  assert.ok(stdout.includes(identity));
});

for (const [key, value] of Object.entries({
  head: "a".repeat(40),
  base_ref: "release",
  draft: true,
  merge_queue: false,
  linked_issues: ["github.com/org/demo#8"],
})) {
  void test("live drift during wait: " + key, (t) => {
    const f = fixture(t);
    const result = waiting(f, () => ({ [key]: value }));
    assert.ok(expectResult(f, result, 3).includes("forge range or linked issues changed"));
  });
}

for (const move of ["policy", "fast-forward", "contains head"]) {
  void test("queue base: " + move, (t) => {
    const f = fixture(t);
    const tip = f.git("commit-tree", f.base + "^{tree}", "-p", f.base, "-m", "independent");
    const result = github(f, (n) => {
      if (n !== 3) return {};
      if (move === "policy") return { agentsBlob: { __typename: "Blob", oid: "c".repeat(40) } };
      return { baseRef: { target: { oid: move === "contains head" ? f.head : tip } } };
    });
    const stdout = expectResult(f, result, move === "fast-forward" ? 0 : 3);
    if (move === "policy") assert.ok(stdout.includes("target policy changed"));
    if (move === "contains head") assert.ok(stdout.includes("already contained"));
  });
}

for (const [key, value] of Object.entries({
  review: "    max_rounds: 2",
  landing: "  landing: {github_check_evidence: true}",
  land_hold_hours: "  land_hold_hours: 6",
  worktrees: "  worktrees: {root: elsewhere}",
  prod_remote: "  prod_remote: upstream",
  repo_aliases: "  ledger:\n    repo_aliases: {demo: other}",
  harnesses: "harnesses: {sample: {enabled: true}}",
})) {
  for (const phase of ["wait-checks", "beforeMutate"]) {
    void test("landing identity at " + phase + ": " + key, (t) => {
      const f = fixture(t);
      const change = () => {
        fs.appendFileSync(f.assets, value + "\n");
        return {};
      };
      const result = phase === "wait-checks" ? waiting(f, change) : atEnqueue(f, change);
      assert.ok(expectResult(f, result, 3).includes(identity), JSON.stringify(result));
      assert.deepEqual(
        fs.readdirSync(join(f.dir, "state")).filter((name) => name.startsWith("land-attempt.")),
        [],
      );
    });
  }
}

// Observe real lock acquisitions and full ledger scans, excluding positional journal reads.
function observe(t: TestContext, f: Fixture, beforeLock: () => void) {
  let active = -1;
  let scans = 0;
  const open = fs.openSync;
  const read = fs.readSync;
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  t.mock.method(fs, "openSync", (...args: Parameters<typeof open>) => {
    if (args[0] === f.ledger + ".reviews.lock.sqlite") beforeLock();
    const fd = open(...args);
    if (args[0] === f.ledger) active = fd;
    else if (fd === active) active = -1;
    return fd;
  });
  t.mock.method(fs, "readSync", (fd: number, ...args: unknown[]) => {
    if (fd === active && args[3] === null) {
      scans++;
      active = -1;
    }
    return Reflect.apply(read, fs, [fd, ...args]) as number;
  });
  syncBuiltinESMExports();
  return () => scans;
}

const CLOSED = { event: "review-cap", decision: "close-and-redesign" };
for (const when of ["execution", "beforeMutate"]) {
  for (const kind of ["irrelevant", "clean", "findings", "continuous", "cap", "decision"]) {
    void test(when + " ledger recheck: " + kind, (t) => {
      const f = fixture(t);
      // Exercise all eight reloads independently of the ordinary review limit.
      if (kind === "continuous") fs.appendFileSync(f.assets, "    max_rounds: 10\n");
      if (kind === "cap") fs.appendFileSync(f.assets, "    max_rounds: 2\n");
      let armed = false;
      let changes = 0;
      const scans = observe(t, f, () => {
        if (!armed || (changes > 0 && kind !== "continuous")) return;
        changes++;
        const review = { ...f.row, run_id: "next-" + changes };
        if (kind === "irrelevant") appendRow(f.ledger, { event: "usage" });
        else if (kind === "decision") appendRow(f.ledger, { ...review, ...CLOSED });
        else if (kind === "findings")
          appendRow(f.ledger, { ...review, result: "findings", findings: { correctness: 1 } });
        else appendRow(f.ledger, review);
      });
      const result = github(f, (n) => {
        if (n === (when === "execution" ? 2 : 3)) armed = true;
        return {};
      });
      const held = ["continuous", "findings", "decision"].includes(kind);
      const stdout = expectResult(f, result, held ? 3 : 0);
      assert.equal(changes, kind === "continuous" ? 8 : 1);
      assert.equal(scans(), kind === "irrelevant" ? 1 : 1 + changes);
      if (kind === "continuous") {
        assert.ok(stdout.includes("review ledger changed continuously"));
        return;
      }
      // Differential oracle: a new invocation sees the same tail before preflight.
      const fresh = fixture(t);
      const next = { ...fresh.row, run_id: "next-1" };
      if (kind === "cap") fs.appendFileSync(fresh.assets, "    max_rounds: 2\n");
      if (kind === "irrelevant") appendRow(fresh.ledger, { event: "usage" });
      else if (kind === "decision") appendRow(fresh.ledger, { ...next, ...CLOSED });
      else if (kind === "findings")
        appendRow(fresh.ledger, { ...next, result: "findings", findings: { correctness: 1 } });
      else appendRow(fresh.ledger, next);
      const cold = github(fresh, () => ({}));
      assert.equal(cold.status, "handled");
      assert.equal(result.status, "handled");
      assert.equal(result.exitCode, cold.exitCode);
      assert.deepEqual(f.mutations, fresh.mutations);
      if (kind === "findings") assert.ok(stdout.includes("review findings: next-1"));
    });
  }
}

void test("unknown enqueue outcome keeps pending marker and never retries", (t) => {
  const f = fixture(t);
  const result = github(f, () => ({}), "timeout");
  assert.ok(expectResult(f, result, 3, 1).includes("queue outcome unknown"));
  const state = join(f.dir, "state");
  const marker = fs.readdirSync(state).find((name) => name.startsWith("land-attempt."));
  assert.ok(marker !== undefined);
  const record = JSON.parse(fs.readFileSync(join(state, marker), "utf8")) as { state: string };
  assert.equal(record.state, "pending");
});

for (const phase of ["before lock", "under lock", "receipt"]) {
  void test("forge-state and receipt guard: " + phase, (t) => {
    const f = fixture(t);
    const state = join(f.dir, "range.json");
    const receipt = join(f.dir, "receipt.json");
    fs.writeFileSync(state, JSON.stringify(f.range));
    const initial = fs.readFileSync(f.ledger, "utf8");
    let injected = false;
    const change = () => {
      if (injected) return;
      injected = true;
      if (phase === "receipt") fs.appendFileSync(f.assets, "  land_hold_hours: 6\n");
      else fs.writeFileSync(state, JSON.stringify({ ...f.range, head: f.base }));
    };
    observe(t, f, () => {
      if (phase === "under lock") change();
    });
    const result = f.run(
      (req) => {
        if (phase === "before lock" && req.args.includes("merge-base")) change();
        if (phase === "receipt" && fs.existsSync(f.ledger + ".reviews.lock.sqlite")) change();
        return spawnExec(req);
      },
      ["--forge-state", state, "--write-receipt", receipt],
    );
    assert.ok(injected, JSON.stringify(result));
    assert.equal(fs.existsSync(receipt), false, JSON.stringify(result));
    if (phase === "receipt")
      assert.ok(
        expectResult(f, result, 3).includes(
          "landing inputs changed before writing the landing receipt; retry with",
        ),
        JSON.stringify(result),
      );
    else {
      if (phase === "under lock")
        assert.deepEqual(result, {
          status: "handled",
          exitCode: 1,
          stdout:
            "action: landing could not finish after locking; check the ledger and rerun land-check\n",
          stderr: "",
        });
      else assert.deepEqual(result, { status: "defer", reason: "landing inputs changed" });
      assert.equal(fs.readFileSync(f.ledger, "utf8"), initial);
    }
  });
}

void test("definitive enqueue rejection holds without a second attempt", (t) => {
  const f = fixture(t);
  const result = github(f, () => ({}), "rejected");
  assert.ok(expectResult(f, result, 3, 1).includes("queue disabled"));
});
