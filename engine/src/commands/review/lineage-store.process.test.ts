// Cross-PR lineage of review rounds on a temp git repo and a temp v4 store under the runner's
// TMPDIR (cases.md "Lineage wiring" LW4, LW6-LW8): PR A's clean first round certifies its blobs as
// pending, A's closing seals them, and its follow-up B starts at v2 and carries A's unchanged blob
// with the start its own first round resolved, as collapse_certified_blobs splits it. A failed
// write certifies nothing and leaves the round to stand.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, test } from "node:test";

import { hermeticRange } from "../../review-pack/hermetic-git.ts";
import { observeBlobs } from "../../review-pack/observed-blobs.ts";
import {
  collapseCertifiedBlobs,
  openLineageReader,
  openStateStore,
  recordInferredLineage,
  resolveLineageStart,
} from "../../state-store/entry.ts";
import type { LineageStart } from "../../state-store/entry.ts";
import { certifyRound, validateNewRound } from "./entry.ts";
import type { CapHooks, CertifyPorts, Row } from "./entry.ts";

const temp = mkdtempSync(join(resolve(tmpdir()), "ao-lineage-store-"));
after(() => rmSync(temp, { recursive: true, force: true }));
const gitEnv = {
  PATH: process.env.PATH ?? "",
  HOME: temp,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
};
const input = { repo: "owner/repo", prodLoc: 10, linkedIssues: ["#7"] };

function repository(name: string) {
  const cwd = join(temp, name);
  mkdirSync(cwd, { recursive: true });
  const git = (...args: string[]) => {
    const config = ["user.name=T", "user.email=t@example.invalid", "commit.gpgSign=false"];
    const result = spawnSync("git", [...config.flatMap((pair) => ["-c", pair]), ...args], {
      cwd,
      env: gitEnv,
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), text);
  };
  const commit = (message: string) => {
    git("add", "-A");
    git("commit", "-q", "--allow-empty", "-m", message);
    return git("rev-parse", "HEAD");
  };
  git("init", "-q");
  return { cwd, write, commit };
}

const paths = ["lib/b.ts", "src/a.ts"];
const options: Row = { max_rounds: 3, on_cap: "ask", post_cap_fix_review: "never" };

/** A first round's hooks: no history, no cap, one patch; only the lineage start is the store's. */
function roundHooks(start: LineageStart, base: string): CapHooks {
  const retry = (_row: Row, runs: readonly string[]) => `retry ${runs.join(" ")}`;
  const refuse = (what: string) => () => {
    throw new Error(`a first round never calls ${what}`);
  };
  return {
    lineageStart: () => start,
    history: () => ({ rounds: [], decision: {}, final: {}, snapshots: [] }),
    correctionPolicy: (given) => given,
    unresolvedSlot: () => false,
    roundPolicy: () => ({}),
    hygieneDelta: () => false,
    patch: {
      retry,
      patchId: () => ({ patch: ["sha1", "ab"] }),
      observe: () => ({ source: "checkout", supplied: base }),
      compare: () => ({ kind: "patch-changed" }),
    },
    retry,
    capCommand: refuse("capCommand"),
    prCoordinates: refuse("prCoordinates"),
    capAction: refuse("capAction"),
    replayCycle: refuse("replayCycle"),
    validateCycle: refuse("validateCycle"),
    acceptVerdict: refuse("acceptVerdict"),
    checkCapRebase: refuse("checkCapRebase"),
    selectedReview: refuse("selectedReview"),
    updatedRangeAction: refuse("updatedRangeAction"),
    capRuns: refuse("capRuns"),
  };
}

/** The PR's first clean full review of base..head, with its lineage start from the store. */
function firstRound(stateDb: string, prRef: string, base: string, head: string) {
  const access = openLineageReader(stateDb, {});
  const start = resolveLineageStart(access, {
    ...input,
    prRef,
    prodFiles: paths,
  });
  if (access.ok) access.store.close();
  const row: Row = {
    event: "review-round",
    run_id: `run-${prRef}`,
    repo: "owner/repo",
    ref: `pr-${prRef}`,
    base,
    head,
    dirty: false,
    result: "clean",
    finding_classes: null,
  };
  const step = validateNewRound(row, options, undefined, roundHooks(start, base));
  assert.ok(step.kind === "cap", JSON.stringify(step));
  // LW7: the round hands back the very start it resolved, for the pack input.
  assert.equal(step.start, start);
  return { row: step.row, start };
}

function certifyPorts(stateDb: string, cwd: string): CertifyPorts {
  return {
    writer: () => ({ ok: true, store: openStateStore(stateDb, { nowMs: 1 }) }),
    observe: (base, head) => observeBlobs(hermeticRange(base, head, { cwd, env: gitEnv }), paths),
    nowMs: () => 2,
  };
}

const stored = (stateDb: string) => {
  const store = openStateStore(stateDb, { nowMs: 1 });
  try {
    const sql =
      "SELECT pr_ref, path, blob_sha, deps_fingerprint, verified_head_sha AS v FROM certified_blobs";
    return store.db.prepare(`${sql} ORDER BY pr_ref, path`).all() as Record<string, string>[];
  } finally {
    store.close();
  }
};

// Python's split for the follow-up: collapse_certified_blobs over the same repo and A's blobs.
const splitOracle = String.raw`
import json, sys
sys.path.insert(0, "skills/agent-orchestration/scripts")
import orch_review_lineage as lineage
cwd, head, base, paths, prior = json.load(sys.stdin)
print(json.dumps(lineage.collapse_certified_blobs(cwd, head, paths, prior, base=base)))
`;

void test("a follow-up PR starts at v2 and carries its parent's certified blobs as Python splits them (LW4, LW7, LW8)", () => {
  const { cwd, write, commit } = repository("carry");
  write("README.md", "# r\n");
  const base = commit("base");
  write("src/a.ts", "export const a = 1;\n");
  write("lib/b.ts", "export const b = 1;\n");
  const headA = commit("PR A");
  const stateDb = join(temp, "carry.sqlite");
  openStateStore(stateDb, { nowMs: 1 }).close();

  const roundA = firstRound(stateDb, "1", base, headA);
  assert.equal(roundA.start.status, "lineage");
  assert.equal(roundA.start.depth, 0);
  assert.equal(Object.hasOwn(roundA.row, "lineage_depth"), false);
  const review = { max_rounds: 3, stop_on_regression: false, after_cap_blocking: [] };
  const certifyA = { repo: "owner/repo", prRef: "1", outcome: "clean", replayed: false } as const;
  const certified = certifyRound(
    { ...certifyA, row: roundA.row, rows: [[0, roundA.row]], options: review },
    certifyPorts(stateDb, cwd),
  );
  assert.deepEqual(certified, { kind: "certified", paths });
  assert.deepEqual(
    stored(stateDb).map((row) => [row.path, row.v]),
    paths.map((path) => [path, `${headA}?`]),
  );

  const store = openStateStore(stateDb, { nowMs: 3 });
  const closing = { ...input, prRef: "1", prodFiles: paths };
  recordInferredLineage(store, { ...closing, closedHeadSha: headA, nowMs: 3 });
  store.close();
  const sealed = stored(stateDb);
  for (const row of sealed) {
    const [head, key] = (row.v ?? "").split("~");
    assert.deepEqual([head, key?.length], [headA, 32]);
  }

  write("lib/b.ts", "export const b = 2;\n");
  const headB = commit("PR B");
  const roundB = firstRound(stateDb, "2", base, headB);
  const startB = roundB.start;
  assert.ok(startB.status === "lineage");
  assert.deepEqual(
    [startB.depth, startB.version, startB.scopeRatchet, startB.parent?.prRef],
    [1, 2, true, "1"],
  );
  assert.equal(roundB.row.lineage_depth, 1);

  const access = openLineageReader(stateDb, {});
  const observed = observeBlobs(hermeticRange(base, headB, { cwd, env: gitEnv }), paths);
  const carry = collapseCertifiedBlobs(access, {
    repo: "owner/repo",
    prRef: "2",
    start: roundB.start,
    paths,
    observed,
  });
  if (access.ok) access.store.close();
  assert.deepEqual([carry.certified, carry.uncertified], [["src/a.ts"], ["lib/b.ts"]]);
  const prior = Object.fromEntries(
    sealed.map((row): [string, Record<string, string | undefined>] => [
      row.path ?? "",
      { blob_sha: row.blob_sha, deps_fingerprint: row.deps_fingerprint },
    ]),
  );
  const python = spawnSync("python3", ["-c", splitOracle], {
    cwd: resolve(import.meta.dirname, "../../../.."),
    encoding: "utf8",
    env: { ...gitEnv, PYTHONIOENCODING: "utf-8" },
    input: JSON.stringify([cwd, headB, base, paths, prior]),
  });
  assert.equal(python.status, 0, python.stderr);
  assert.deepEqual(JSON.parse(python.stdout) as unknown, [carry.certified, carry.uncertified]);
});

void test("a store write that fails certifies nothing and leaves the round to stand (LW6)", () => {
  const { cwd, write, commit } = repository("refused");
  write("README.md", "# r\n");
  const base = commit("base");
  write("src/a.ts", "export const a = 1;\n");
  write("lib/b.ts", "export const b = 1;\n");
  const head = commit("PR");
  const stateDb = join(temp, "refused.sqlite");
  const store = openStateStore(stateDb, { nowMs: 1 });
  store.db.exec(`CREATE TRIGGER refuse BEFORE INSERT ON certified_blobs WHEN NEW.path = 'src/a.ts'
    BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
  store.close();
  const round = firstRound(stateDb, "3", base, head);
  const outcome = certifyRound(
    {
      repo: "owner/repo",
      prRef: "3",
      row: round.row,
      outcome: "clean",
      replayed: false,
      rows: [[0, round.row]],
      options: { max_rounds: 3, stop_on_regression: false, after_cap_blocking: [] },
    },
    certifyPorts(stateDb, cwd),
  );
  // The fixed cause of the write stage, never SQLite's text.
  assert.equal(outcome.kind, "warning");
  assert.ok(
    outcome.message.startsWith("certified blobs not recorded (the state store write failed); "),
  );
  assert.ok(!outcome.message.includes("disk full"), outcome.message);
  assert.deepEqual(stored(stateDb), []);
});
