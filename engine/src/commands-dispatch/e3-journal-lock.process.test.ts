import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { cachePathForArchive } from "../host/ledger-cache.ts";
import { cleanRef } from "../projection/clean-ref.ts";
import { runDispatchCheck, type DispatchEnv, type DispatchResult } from "./entry.ts";
import {
  flags,
  identity,
  lines,
  NOW,
  receipt,
  ref,
  round,
  rounds,
  sandbox,
  type Case,
  type Fields,
  type Sandbox,
} from "./verdict-harness.process.test.ts";

type Hooks = {
  beforeLock?: (attempt: number) => void;
  insideLock?: (attempt: number) => void;
  onReload?: (attempt: number, serialized: boolean) => void;
  onLedgerRead?: (insideLock: boolean) => void;
};

const runHooked = runDispatchCheck as (
  argv: readonly string[],
  env: DispatchEnv,
  hooks?: Hooks,
) => DispatchResult;

function withBox<T>(spec: Case, body: (box: Sandbox, dispatchEnv: DispatchEnv) => T): T {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "e3-journal-lock-")));
  try {
    const box = sandbox(spec, base);
    const dispatchEnv: DispatchEnv = {
      cwd: box.cwd,
      assetsPath: join(box.home, "assets.yaml"),
      repoRoot: box.work,
      env: box.env,
    };
    return body(box, dispatchEnv);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

function makeFinalFixture(
  box: Sandbox,
  extraLedger: Fields[] = [],
): { base: string; head: string; argv: string[]; ledger: string } {
  const ledger = join(box.home, "ledger.jsonl");
  box.repo.commit("note.txt", "x");
  box.repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  box.repo.git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  const base = box.repo.git("rev-parse", "HEAD");
  box.repo.commit("note.txt", "y");
  const head = box.repo.git("rev-parse", "HEAD");
  const capRow: Fields = {
    event: "review-cap",
    repo: "r",
    ref: cleanRef(ref),
    decision: "final-review",
    ts: "2026-03-02T10:00:00+00:00",
    base,
    head,
    cycle: "c".repeat(32),
    ref_identity: identity,
    host_id: "h",
    skill_version: "1.0.0",
    idempotency_key: "1".repeat(32),
  };
  writeFileSync(
    ledger,
    lines(
      receipt({ base, head, review_families: ["claude"] }),
      ...rounds(3),
      capRow,
      ...extraLedger,
    ),
  );
  return {
    base,
    head,
    ledger,
    argv: [...flags({ "--base": base, "--head": head, "--repo-dir": "." }), "--final-review"],
  };
}

void test("E3 pre-lock read: disjoint ledger and git writes incur 0 reloads and match Python", () => {
  const disjoint = lines(
    { event: "usage", ts: NOW, repo: "r", ref: cleanRef(ref), tokens: 10 },
    { event: "gate", ts: NOW, repo: "r", ref: cleanRef(ref), gate: "g" },
    { event: "quota-sample", ts: NOW, provider: "claude" },
    { event: "stalled-tick", ts: NOW, repo: "r" },
    { event: "board-nudge", ts: NOW, repo: "r" },
    { event: "runtime-evidence", ts: NOW, repo: "r" },
    round({ repo: "other", ref: "github.com/other/x#99", run_id: "other-99" }),
    round({ repo: "r", ref: "github.com/o/r#99", run_id: "same-99" }),
  );
  const argv = flags();
  const res = withBox({ name: "disjoint", ledger: lines(receipt()) }, (box, env) => {
    const reads: boolean[] = [];
    const reloads: [number, boolean][] = [];
    const ledger = join(box.home, "ledger.jsonl");
    const out = runHooked(argv, env, {
      onLedgerRead: (inside) => reads.push(inside),
      onReload: (attempt, ser) => reloads.push([attempt, ser]),
      insideLock: (attempt) => {
        if (attempt !== 0) return;
        appendFileSync(ledger, disjoint);
        box.repo.git("status");
        writeFileSync(join(box.work, "scratch.txt"), "untracked\n");
        spawnSync("git", ["hash-object", "-w", "--stdin"], {
          cwd: box.work,
          input: "loose-obj\n",
          env: box.env,
        });
      },
    });
    assert.equal(out.status, "handled");
    assert.deepEqual(reads, [false], "expected one pre-lock ledger read");
    assert.deepEqual(reloads, [], "disjoint writes and git activity must not reload");
    return out;
  });

  withBox({ name: "disjoint-py", ledger: lines(receipt()) + disjoint }, (pyBox) => {
    const py = pyBox.python(argv);
    assert.equal(res.status, "handled");
    assert.equal(res.exitCode, py.status);
    assert.equal(res.stdout, py.stdout);
    assert.equal(res.stderr, py.stderr);
  });
});

void test("E3 retries once on a relevant write then succeeds, and falls back after 3 conflicts", () => {
  withBox({ name: "retry-once", ledger: lines(receipt()) }, (box, env) => {
    const ledger = join(box.home, "ledger.jsonl");
    const reloads: [number, boolean][] = [];
    const res = runHooked(flags(), env, {
      onReload: (attempt, ser) => reloads.push([attempt, ser]),
      insideLock: (attempt) => {
        if (attempt === 0) appendFileSync(ledger, lines(round({ run_id: "r-concurrent" })));
      },
    });
    assert.equal(res.status, "handled");
    assert.equal(res.exitCode, 0);
    assert.deepEqual(reloads, [[1, false]]);
  });

  withBox({ name: "fallback-3", ledger: lines(receipt()) }, (box, env) => {
    const reloads: [number, boolean][] = [];
    const reads: boolean[] = [];
    const res = runHooked(flags(), env, {
      onLedgerRead: (inside) => reads.push(inside),
      onReload: (attempt, ser) => reloads.push([attempt, ser]),
      insideLock: (attempt) => {
        writeFileSync(
          join(box.work, "AGENTS.md"),
          `## Orchestration\n\n- Repo-name: r\n# ${attempt}\n`,
        );
      },
    });
    assert.equal(res.status, "handled");
    assert.equal(res.exitCode, 0);
    assert.deepEqual(reloads, [
      [1, false],
      [2, false],
      [3, true],
    ]);
    assert.equal(reads.at(-1), true, "serialized fallback must read inside lock");
  });
});

void test("E3 archived receipt matches Python and never persists governance cache on defer", () => {
  const archiveName = "ledger.jsonl.archive-0000000000000001";
  const argv = flags();
  const res = withBox(
    { name: "archive", ledger: "", files: { [archiveName]: lines(receipt()) } },
    (_box, env) => runHooked(argv, env),
  );
  withBox(
    { name: "archive-py", ledger: "", files: { [archiveName]: lines(receipt()) } },
    (pyBox) => {
      const py = pyBox.python(argv);
      assert.equal(res.status, "handled");
      assert.equal(res.exitCode, py.status);
      assert.equal(res.stdout, py.stdout);
      assert.equal(res.stderr, py.stderr);
    },
  );

  withBox(
    { name: "archive-defer", ledger: "", files: { [archiveName]: lines(receipt(), ...rounds(3)) } },
    (box, env) => {
      const cacheFile = cachePathForArchive(join(box.home, archiveName), box.env);
      const out = runHooked(argv, env);
      assert.equal(out.status, "defer");
      if (cacheFile !== undefined) assert.equal(existsSync(cacheFile), false);
    },
  );
});

void test("E3 GIT_EDITOR and GIT_PAGER currently defer via watchPlainGit without mutating ledger", () => {
  for (const [label, extraEnv] of [
    ["GIT_EDITOR", { GIT_EDITOR: "true" }],
    ["GIT_PAGER", { GIT_PAGER: "cat" }],
    ["GIT_EDITOR+GIT_PAGER", { GIT_EDITOR: "true", GIT_PAGER: "cat" }],
  ] as const) {
    withBox({ name: `rev-${label}`, ledger: lines(receipt()), env: extraEnv }, (box, env) => {
      const ledger = join(box.home, "ledger.jsonl");
      const before = readFileSync(ledger, "utf8");
      const res = runHooked(flags(), env);
      assert.equal(res.status, "defer", `ordinary reviewer with ${label} must defer`);
      assert.equal(readFileSync(ledger, "utf8"), before);
    });

    withBox(
      { name: `imp-${label}`, ledger: lines(receipt({ role: "implementer" })), env: extraEnv },
      (box, env) => {
        const ledger = join(box.home, "ledger.jsonl");
        const before = readFileSync(ledger, "utf8");
        const res = runHooked(flags({ "--role": "implementer" }), env);
        assert.equal(res.status, "defer", `implementer with ${label} must defer`);
        assert.equal(readFileSync(ledger, "utf8"), before);
      },
    );

    withBox({ name: `fin-${label}`, ledger: "", env: extraEnv }, (box, env) => {
      const { argv, ledger } = makeFinalFixture(box);
      const before = readFileSync(ledger, "utf8");
      const res = runHooked(argv, env);
      assert.equal(res.status, "defer", `final-review with ${label} must defer`);
      assert.equal(readFileSync(ledger, "utf8"), before);
    });
  }
});

void test("E3 foreign row carrying commit SHAs defers pre-lock because object presence is unguarded", () => {
  withBox(
    {
      name: "foreign-sha",
      ledger: lines(receipt(), {
        event: "implementation",
        ts: NOW,
        repo: "other",
        ref: "slice-12",
        role: "implementer",
        base: "1".repeat(40),
        head: "2".repeat(40),
      }),
    },
    (box, env) => {
      const ledger = join(box.home, "ledger.jsonl");
      const before = readFileSync(ledger, "utf8");
      const res = runHooked(flags(), env);
      assert.equal(res.status, "defer");
      assert.equal(readFileSync(ledger, "utf8"), before);
    },
  );
});

void test("E3 --final-review stays native without GIT_EDITOR/GIT_PAGER and matches Python", () => {
  const res = withBox({ name: "final-native", ledger: "" }, (box, env) => {
    const { argv } = makeFinalFixture(box);
    const reads: boolean[] = [];
    const reloads: [number, boolean][] = [];
    const out = runHooked(argv, env, {
      onLedgerRead: (inside) => reads.push(inside),
      onReload: (attempt, ser) => reloads.push([attempt, ser]),
    });
    assert.equal(out.status, "handled");
    assert.deepEqual(reads, [false]);
    assert.deepEqual(reloads, []);
    return out;
  });

  withBox({ name: "final-py", ledger: "" }, (pyBox) => {
    const { argv } = makeFinalFixture(pyBox);
    const py = pyBox.python(argv);
    assert.equal(res.status, "handled");
    assert.equal(res.exitCode, py.status);
    assert.equal(res.stdout, py.stdout);
    assert.equal(res.stderr, py.stderr);
  });
});
