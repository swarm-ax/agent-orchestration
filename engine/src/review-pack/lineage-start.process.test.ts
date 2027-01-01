// review-pack's lineage section starts where review-round r1 starts (#617 B3c-1): the admission
// rule of resolveLineageStart, on the read-only snapshot, with a visible store failure.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { PROCESS_HANG_TIMEOUT_MS } from "../../tooling/process-timeout.fixture.ts";
import { pythonRegex } from "../parity/regex.ts";
import { openStateStore, recordInferredLineage } from "../state-store/entry.ts";

const cli = fileURLToPath(new URL("../cli.ts", import.meta.url));
const KEY_RE = pythonRegex("^~[0-9a-f]{32}\\Z");

type Section = {
  status: string;
  reason?: string;
  action?: string;
  lineageId?: string;
  depth?: number;
  version?: number;
  round?: number;
  scopeRatchet?: boolean;
  parentPrRef?: string | null;
};

function repository(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "orch-review-pack-start-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, "repo");
  mkdirSync(cwd);
  const git = (...args: string[]) => {
    const config = ["user.name=Test", "user.email=test@example.com", "commit.gpgsign=false"];
    const result = spawnSync("git", [...config.flatMap((pair) => ["-c", pair]), ...args], {
      cwd,
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const write = (path: string, contents: string) => {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), contents);
  };
  const commit = (message: string) => {
    git("add", "-A");
    git("commit", "--allow-empty", "-m", message);
    return git("rev-parse", "HEAD");
  };
  git("init", "-q");
  return { cwd, write, commit, stateDb: join(root, "state.sqlite") };
}

function pack(cwd: string, ...args: string[]) {
  const { AO_NO_DAEMON: _daemon, AO_ENGINE: _engine, ...env } = process.env;
  const result = spawnSync(process.execPath, [cli, "review-pack", "--sieve-only", ...args], {
    cwd,
    encoding: "utf8",
    env,
    timeout: PROCESS_HANG_TIMEOUT_MS,
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

void test("review-pack never builds a closed PR on a PR recorded after it (L1)", (t) => {
  const { cwd, write, commit, stateDb } = repository(t);
  const base = commit("base");
  write("src/a.ts", "export const a = 1;\n");
  write("src/b.ts", "export const b = 2;\n");
  const head = commit("head");
  const files = ["src/a.ts", "src/b.ts"];
  const store = openStateStore(stateDb, { nowMs: 1 });
  const closing = { repo: "owner/repo", prodFiles: files, prodLoc: 2, linkedIssues: [] };
  // PR 1 closes, PR 2 follows it up and closes, then PR 1 is reopened and packed again.
  recordInferredLineage(store, { ...closing, prRef: "1", closedHeadSha: base, nowMs: 1 });
  recordInferredLineage(store, { ...closing, prRef: "2", closedHeadSha: head, nowMs: 2 });
  store.close();
  const section = (pr: string) => {
    const args = ["--base", base, "--head", head, "--repo", "owner/repo", "--pr", pr];
    const json = JSON.parse(pack(cwd, ...args, "--state-db", stateDb, "--json")) as {
      lineage?: Section;
    };
    return { json: json.lineage, text: pack(cwd, ...args, "--state-db", stateDb) };
  };
  const reopened = section("1");
  assert.equal(reopened.json?.status, "inferred", JSON.stringify(reopened.json));
  assert.equal(reopened.json.parentPrRef, null);
  assert.equal(reopened.json.depth, 0);
  assert.deepEqual(
    [reopened.json.version, reopened.json.round, reopened.json.scopeRatchet],
    [1, 1, false],
  );
  assert.match(reopened.text, pythonRegex(String.raw`effective LOC; first round v1 r1\.$`, "m"));
  const followUp = section("2");
  assert.equal(followUp.json?.parentPrRef, "1");
  assert.match(followUp.json.lineageId ?? "", KEY_RE);
  assert.deepEqual(
    [followUp.json.depth, followUp.json.version, followUp.json.scopeRatchet],
    [1, 2, true],
  );
  assert.match(
    followUp.text,
    pythonRegex(String.raw`\(parent 1, 2 LOC\); first round v2 r1 with the Scope Ratchet\.$`, "m"),
  );
  const next = section("3");
  assert.equal(next.json?.parentPrRef, "2");
  assert.equal(next.json.lineageId, followUp.json.lineageId);
  assert.deepEqual([next.json.depth, next.json.version, next.json.scopeRatchet], [2, 3, true]);
});

void test("review-pack reports a failed lineage read as unavailable, never as a root (L4)", (t) => {
  const { cwd, write, commit, stateDb } = repository(t);
  const base = commit("base");
  write("src/a.ts", "export const a = 1;\n");
  const head = commit("head");
  const store = openStateStore(stateDb, { nowMs: 1 });
  const closing = { repo: "owner/repo", prodFiles: ["src/a.ts"], prodLoc: 1, linkedIssues: [] };
  recordInferredLineage(store, { ...closing, prRef: "1", closedHeadSha: base, nowMs: 1 });
  store.db.exec("UPDATE pr_lineage SET prod_files_json = 'not json'");
  store.close();
  const args = ["--base", base, "--head", head, "--repo", "owner/repo", "--pr", "2"];
  const json = JSON.parse(pack(cwd, ...args, "--state-db", stateDb, "--json")) as {
    lineage?: Section;
  };
  assert.equal(json.lineage?.status, "unavailable", JSON.stringify(json.lineage));
  assert.match(json.lineage.reason ?? "", pythonRegex("state store"));
  assert.match(json.lineage.action ?? "", pythonRegex("--state-db"));
  assert.equal(json.lineage.depth, undefined);
});

void test("review-pack splits a docs-only monolith over the files its guard counted (L6)", (t) => {
  const { cwd, write, commit, stateDb } = repository(t);
  const base = commit("base");
  const lines = (count: number) => "line\n".repeat(count);
  write("docs/guide.md", lines(400));
  write("docs/api/index.md", lines(300));
  write("pnpm-lock.yaml", lines(50));
  const head = commit("head");
  const store = openStateStore(stateDb, { nowMs: 1 });
  const files = { prodFiles: [], allFiles: ["docs/api/index.md", "docs/guide.md"] };
  const closing = { repo: "owner/repo", ...files, prodLoc: 700, linkedIssues: [] };
  recordInferredLineage(store, { ...closing, prRef: "1", closedHeadSha: base, nowMs: 1 });
  recordInferredLineage(store, { ...closing, prRef: "2", closedHeadSha: head, nowMs: 2 });
  store.close();
  const args = ["--base", base, "--head", head, "--repo", "owner/repo", "--pr", "3"];
  const json = JSON.parse(pack(cwd, ...args, "--state-db", stateDb, "--json")) as {
    lineage?: Section & { split?: unknown; metrics?: { prodFiles: string[] } };
  };
  assert.equal(json.lineage?.depth, 2, JSON.stringify(json.lineage));
  assert.deepEqual(json.lineage.metrics?.prodFiles, []);
  assert.deepEqual(json.lineage.split, {
    groups: [{ prefix: "docs", files: ["docs/api/index.md", "docs/guide.md"] }],
    leftOut: [],
  });
  const text = pack(cwd, ...args, "--state-db", stateDb);
  assert.match(
    text,
    pythonRegex(
      String.raw`^Split group docs: 2 files \(docs/api/index\.md, docs/guide\.md\)$`,
      "m",
    ),
  );
});
