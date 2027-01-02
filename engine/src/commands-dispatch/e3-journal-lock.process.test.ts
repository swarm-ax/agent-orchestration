import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { cachePathForArchive } from "../host/ledger-cache.ts";
import { cleanRef } from "../projection/clean-ref.ts";
import { runDispatchCheck, type DispatchEnv } from "./entry.ts";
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

const runHooked = runDispatchCheck;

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
    round({
      repo: "other",
      ref: "github.com/other/x#99",
      run_id: "other-99",
      ref_identity: {
        ...identity,
        repo_path: "other/x",
        item_id: "99",
        proof: { fetch: "github.com/other/x" },
      },
    }),
    round({
      repo: "r",
      ref: "github.com/o/r#99",
      run_id: "same-99",
      ref_identity: { ...identity, item_id: "99" },
    }),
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

void test("E3 retries once on a relevant write then succeeds, and skips serialization on host changes", () => {
  withBox({ name: "retry-once", ledger: lines(receipt()) }, (box, env) => {
    const ledger = join(box.home, "ledger.jsonl");
    const reloads: [number, boolean][] = [];
    const lockMeter = { waitMs: 0, attempts: 0 };
    const res = runHooked(
      flags(),
      { ...env, lockMeter },
      {
        onReload: (attempt, ser) => reloads.push([attempt, ser]),
        insideLock: (attempt) => {
          if (attempt === 0) appendFileSync(ledger, lines(round({ run_id: "r-concurrent" })));
        },
      },
    );
    assert.equal(res.status, "handled");
    assert.equal(res.exitCode, 0);
    assert.deepEqual(reloads, [[1, false]]);
    assert.equal(lockMeter.attempts, 2);
    assert.equal(lockMeter.waitMs, 0);
  });

  withBox({ name: "fallback-3", ledger: lines(receipt()) }, (box, env) => {
    const reloads: [number, boolean][] = [];
    const reads: boolean[] = [];
    const lockMeter = { waitMs: 0, attempts: 0 };
    const res = runHooked(
      flags(),
      { ...env, lockMeter },
      {
        onLedgerRead: (inside) => reads.push(inside),
        onReload: (attempt, ser) => reloads.push([attempt, ser]),
        insideLock: (attempt) => {
          writeFileSync(
            join(box.work, "AGENTS.md"),
            `## Orchestration\n\n- Repo-name: r\n# ${attempt}\n`,
          );
        },
      },
    );
    assert.deepEqual(res, { status: "defer", reason: "the ledger changed meanwhile" });
    assert.deepEqual(reloads, [
      [1, false],
      [2, false],
    ]);
    assert.deepEqual(reads, [false, false, false]);
    assert.equal(lockMeter.attempts, 3);
  });
});

void test("E3 archived receipt matches Python and never persists governance cache on a defer or hold", () => {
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

  const decided = round({ event: "review-cap", decision: "final-review" });
  for (const [status, extra] of [
    ["defer", [decided]],
    ["handled", []],
  ] as const) {
    const files = { [archiveName]: lines(receipt(), ...rounds(3), ...extra) };
    withBox({ name: `archive-${status}`, ledger: "", files }, (box, env) => {
      const cacheFile = cachePathForArchive(join(box.home, archiveName), box.env);
      const out = runHooked(argv, env);
      assert.equal(out.status, status);
      if (out.status === "handled") assert.equal(out.exitCode, 3);
      if (cacheFile !== undefined) assert.equal(existsSync(cacheFile), false);
    });
  }
});

void test("E3 GIT_EDITOR and GIT_PAGER stay native via watchPlainGit and match Python", () => {
  for (const [label, extraEnv] of [
    ["GIT_EDITOR", { GIT_EDITOR: "true" }],
    ["GIT_PAGER", { GIT_PAGER: "cat" }],
    ["GIT_EDITOR+GIT_PAGER", { GIT_EDITOR: "true", GIT_PAGER: "cat" }],
  ] as const) {
    const revOut = withBox(
      { name: `rev-${label}`, ledger: lines(receipt()), env: extraEnv },
      (_box, env) => runHooked(flags(), env),
    );
    withBox({ name: `rev-${label}-py`, ledger: lines(receipt()), env: extraEnv }, (pyBox) => {
      const py = pyBox.python(flags());
      assert.equal(revOut.status, "handled", `ordinary reviewer with ${label} must stay native`);
      assert.equal(revOut.exitCode, py.status);
      assert.equal(revOut.stdout, py.stdout);
      assert.equal(revOut.stderr, py.stderr);
    });

    const impOut = withBox(
      { name: `imp-${label}`, ledger: lines(receipt({ role: "implementer" })), env: extraEnv },
      (_box, env) => runHooked(flags({ "--role": "implementer" }), env),
    );
    withBox(
      { name: `imp-${label}-py`, ledger: lines(receipt({ role: "implementer" })), env: extraEnv },
      (pyBox) => {
        const py = pyBox.python(flags({ "--role": "implementer" }));
        assert.equal(impOut.status, "handled", `implementer with ${label} must stay native`);
        assert.equal(impOut.exitCode, py.status);
        assert.equal(impOut.stdout, py.stdout);
        assert.equal(impOut.stderr, py.stderr);
      },
    );

    const finOut = withBox({ name: `fin-${label}`, ledger: "", env: extraEnv }, (box, env) => {
      const { argv } = makeFinalFixture(box);
      return runHooked(argv, env);
    });
    withBox({ name: `fin-${label}-py`, ledger: "", env: extraEnv }, (pyBox) => {
      const { argv } = makeFinalFixture(pyBox);
      const py = pyBox.python(argv);
      assert.equal(finOut.status, "handled", `final-review with ${label} must stay native`);
      assert.equal(finOut.exitCode, py.status);
      assert.equal(finOut.stdout, py.stdout);
      assert.equal(finOut.stderr, py.stderr);
    });
  }
});

void test("E3 --observed allows symlinked parent dir but defers on symlinked leaf", () => {
  const payload = JSON.stringify({
    structuredContent: {
      childRunId: "run-1",
      modelSelection: {
        providerInstanceId: "claude",
        model: "claude-opus-5-5",
        options: [
          { id: "effort", value: "high" },
          { id: "fastMode", value: false },
        ],
      },
    },
  });
  const obsArgs = (path: string) =>
    flags({
      "--observed": path,
      "--worker-run": null,
      "--provider": null,
      "--model": null,
      "--effort": null,
      "--service-tier": null,
    });

  // Regular file inside a symlinked parent dir stays native (entry.symlink === false).
  withBox({ name: "obs-parent-link", ledger: lines(receipt()) }, (box, env) => {
    const realDir = join(box.home, "obs-real");
    const linkDir = join(box.home, "obs-link");
    mkdirSync(realDir, { recursive: true });
    writeFileSync(join(realDir, "obs.json"), payload);
    symlinkSync(realDir, linkDir);
    const out = runHooked(obsArgs(join(linkDir, "obs.json")), env);
    assert.equal(out.status, "handled");
    assert.equal(out.exitCode, 0);
  });

  // Symlinked leaf file defers without mutating ledger (entry.symlink === true).
  withBox({ name: "obs-leaf-link", ledger: lines(receipt()) }, (box, env) => {
    const ledger = join(box.home, "ledger.jsonl");
    const before = readFileSync(ledger, "utf8");
    const target = join(box.home, "obs-target.json");
    const link = join(box.home, "obs-leaf.json");
    writeFileSync(target, payload);
    symlinkSync(target, link);
    const out = runHooked(obsArgs(link), env);
    assert.equal(out.status, "defer");
    assert.equal(readFileSync(ledger, "utf8"), before);
  });
});

void test("E3 a journal defer keeps its own reason", () => {
  withBox({ name: "journal-reason", ledger: lines(receipt()) }, (box, env) => {
    const ledger = join(box.home, "ledger.jsonl");
    const target = join(box.home, "ledger-target.jsonl");
    renameSync(ledger, target);
    symlinkSync(target, ledger);
    const linked = runHooked(flags(), env);
    assert.equal(linked.status, "handled", JSON.stringify(linked));
    assert.equal(linked.exitCode, 0);

    // A dangling symlink still defers with the journal's own reason.
    rmSync(ledger);
    symlinkSync(join(box.home, "ledger-missing.jsonl"), ledger);
    const out = runHooked(flags(), env);
    assert.equal(out.status, "defer");
    assert.equal(out.reason, "unsupported ledger layout");
  });
});

void test("E3 foreign commit SHAs use journaled object checks outside the lock", () => {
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
    (_box, env) => {
      const reloads: [number, boolean][] = [];
      const res = runHooked(flags(), env, {
        onReload: (attempt, ser) => reloads.push([attempt, ser]),
      });
      assert.equal(res.status, "handled", JSON.stringify(res));
      assert.equal(res.exitCode, 0);
      assert.deepEqual(reloads, []);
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
