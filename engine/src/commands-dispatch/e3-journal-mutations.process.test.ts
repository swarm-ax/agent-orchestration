import assert from "node:assert/strict";
import {
  appendFileSync,
  chmodSync,
  closeSync,
  ftruncateSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { underReviewsLock } from "../commands/review/reviews-lock.ts";
import { cleanRef } from "../projection/clean-ref.ts";
import { runDispatchCheck, type DispatchEnv } from "./entry.ts";
import {
  assets,
  flags,
  identity,
  lines,
  NOW,
  paused,
  receipt,
  ref,
  rounds,
  sandbox,
  type Case,
  type Fields,
  type Sandbox,
} from "./verdict-harness.process.test.ts";

const runHooked = runDispatchCheck;

function withBox<T>(spec: Case, body: (box: Sandbox, dispatchEnv: DispatchEnv) => T): T {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "e3-journal-mut-")));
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

void test("L1/L3/L6: truncate-to-0, truncate+regrow+usage, and prefix rewrite+usage never pass", () => {
  const usageRow = JSON.stringify({ event: "usage", ts: NOW, repo: "r", tokens: 1 }) + "\n";

  // L1: truncate to 0 under lock -> reloads and refuses (receipt missing) matching Python.
  const r1 = withBox({ name: "L1", ledger: lines(receipt()) }, (box, env) => {
    const ledger = join(box.home, "ledger.jsonl");
    const reloads: number[] = [];
    const out = runHooked(flags(), env, {
      onReload: (a) => reloads.push(a),
      insideLock: (a) => {
        if (a === 0) truncateSync(ledger, 0);
      },
    });
    assert.ok(reloads.length >= 1, "L1 must invalidate journal");
    return out;
  });
  withBox({ name: "L1-py", ledger: "" }, (pyBox) => {
    const py = pyBox.python(flags());
    assert.equal(r1.status, "handled");
    assert.equal(r1.exitCode, py.status);
    assert.equal(r1.stdout, py.stdout);
  });

  // L3: truncate + regrow on same inode with usage rows larger than original -> reloads & matches Python.
  const regrown = usageRow.repeat(30);
  const r3 = withBox({ name: "L3", ledger: lines(receipt()) }, (box, env) => {
    const ledger = join(box.home, "ledger.jsonl");
    const reloads: number[] = [];
    const out = runHooked(flags(), env, {
      onReload: (a) => reloads.push(a),
      insideLock: (a) => {
        if (a !== 0) return;
        const fd = openSync(ledger, "r+");
        try {
          ftruncateSync(fd, 0);
          writeSync(fd, regrown, 0, "utf8");
        } finally {
          closeSync(fd);
        }
      },
    });
    assert.ok(reloads.length >= 1, "L3 must invalidate journal");
    return out;
  });
  withBox({ name: "L3-py", ledger: regrown }, (pyBox) => {
    const py = pyBox.python(flags());
    assert.equal(r3.status, "handled");
    assert.equal(r3.exitCode, py.status);
    assert.equal(r3.stdout, py.stdout);
  });

  // L6: in-place prefix rewrite (same inode) + usage append -> reloads & matches Python.
  const corrupted = "X" + lines(receipt()).slice(1) + usageRow;
  const r6 = withBox({ name: "L6", ledger: lines(receipt()) }, (box, env) => {
    const ledger = join(box.home, "ledger.jsonl");
    const reloads: number[] = [];
    const out = runHooked(flags(), env, {
      onReload: (a) => reloads.push(a),
      insideLock: (a) => {
        if (a !== 0) return;
        const fd = openSync(ledger, "r+");
        try {
          writeSync(fd, "X", 0, "utf8");
        } finally {
          closeSync(fd);
        }
        appendFileSync(ledger, usageRow);
      },
    });
    assert.ok(reloads.length >= 1, "L6 must invalidate journal");
    return out;
  });
  withBox({ name: "L6-py", ledger: corrupted }, (pyBox) => {
    const py = pyBox.python(flags());
    assert.equal(r6.status, "handled");
    assert.equal(r6.exitCode, py.status);
    assert.equal(r6.stdout, py.stdout);
  });
});

function assertReloaded(
  res: ReturnType<typeof runHooked>,
  tc: { name: string; held?: true; exitCode?: number },
  { box, argv, ledger }: { box: Sandbox; argv: string[]; ledger: string },
): void {
  assert.equal(res.status, tc.held === true ? "handled" : "defer", tc.name);
  if (res.status !== "handled") return;
  assert.equal(readFileSync(ledger, "utf8").includes('"event":"dispatch-check"'), false, tc.name);
  const py = box.python(argv);
  assert.equal(py.status, tc.exitCode ?? 3, tc.name);
  assert.deepEqual([res.exitCode, res.stdout, res.stderr], [py.status, py.stdout, py.stderr]);
}

void test("L15/L8/relevant writes: malformed tail, rotation, cap hit, and retro hold invalidate", () => {
  const cases: {
    name: string;
    role?: "implementer";
    held?: true;
    mutate: (box: Sandbox, ledger: string) => void;
  }[] = [
    {
      name: "malformed 4301-digit integer in tail",
      mutate: (_b, ledger) => appendFileSync(ledger, `{"event":"usage","n":${"9".repeat(4301)}}\n`),
    },
    {
      name: "NUL escape in tail",
      mutate: (_b, ledger) => appendFileSync(ledger, '{"event":"usage","x":"\\u0000"}\n'),
    },
    {
      name: "rotation to .archive-0000000000000001 + cap hit",
      held: true,
      mutate: (_b, ledger) => {
        renameSync(ledger, `${ledger}.archive-0000000000000001`);
        writeFileSync(ledger, lines(...rounds(3)));
      },
    },
    {
      name: "concurrent review-round hitting cap",
      held: true,
      mutate: (_b, ledger) => appendFileSync(ledger, lines(...rounds(3))),
    },
    {
      name: "concurrent retro dispatch-hold for implementer",
      role: "implementer",
      mutate: (_b, ledger) =>
        appendFileSync(
          ledger,
          lines({ event: "dispatch-hold", ts: NOW, repo: "r", ref: cleanRef(ref) }),
        ),
    },
  ];
  for (const tc of cases) {
    const initial = lines(receipt(tc.role === undefined ? {} : { role: tc.role }));
    withBox({ name: tc.name, ledger: initial }, (box, env) => {
      const ledger = join(box.home, "ledger.jsonl");
      const reloads: number[] = [];
      const argv = tc.role === undefined ? flags() : flags({ "--role": tc.role });
      const res = runHooked(argv, env, {
        onReload: (a) => reloads.push(a),
        insideLock: (a) => {
          if (a === 0) tc.mutate(box, ledger);
        },
      });
      assert.ok(reloads.length >= 1, `${tc.name}: must reload`);
      assertReloaded(res, tc, { box, argv, ledger });
    });
  }
});

void test("side files and symlink repoints under lock invalidate journal and defer or hold", () => {
  const sideCases: { name: string; held?: true; exitCode?: number; mutate: (box: Sandbox, ledger: string) => void }[] =
    [
      {
        name: "assets.yaml lowered max_rounds",
        held: true,
        mutate: (b) =>
          writeFileSync(
            join(b.home, "assets.yaml"),
            assets.replace("preferences:\n", "preferences:\n  review:\n    max_rounds: 1\n"),
          ),
      },
      {
        name: "paused plan added under plans/",
        held: true,
        exitCode: 0,
        mutate: (b) => {
          mkdirSync(join(b.home, "plans"), { recursive: true });
          for (const [rel, body] of Object.entries(paused("ref o/r#12", "#12")))
            writeFileSync(join(b.home, rel), body);
        },
      },
      {
        name: "symlinked ledger parent dir repointed to capped dir",
        held: true,
        mutate: (b) => {
          const alt = join(b.home, "alt-dir");
          mkdirSync(alt, { recursive: true });
          writeFileSync(join(alt, "ledger.jsonl"), lines(receipt(), ...rounds(3)));
          const link = join(b.home, "live-dir");
          unlinkSync(link);
          symlinkSync(alt, link);
        },
      },
    ];
  for (const tc of sideCases) {
    const initial = lines(receipt(), ...rounds(1));
    withBox({ name: tc.name, ledger: initial }, (box, env) => {
      let ledger = join(box.home, "ledger.jsonl");
      let argv = flags();
      if (tc.name.includes("symlinked ledger parent")) {
        const dirA = join(box.home, "dir-a");
        mkdirSync(dirA, { recursive: true });
        writeFileSync(join(dirA, "ledger.jsonl"), initial);
        const link = join(box.home, "live-dir");
        symlinkSync(dirA, link);
        ledger = join(link, "ledger.jsonl");
        argv = flags({ "--ledger": ledger });
      }
      const reloads: number[] = [];
      const res = runHooked(argv, env, {
        onReload: (a) => reloads.push(a),
        insideLock: (a) => {
          if (a === 0) tc.mutate(box, ledger);
        },
      });
      assert.ok(reloads.length >= 1, `${tc.name}: must reload`);
      assertReloaded(res, tc, { box, argv, ledger });
    });
  }
});

void test("final-review git ref and remote mutations under lock invalidate journal and defer", () => {
  for (const kind of ["delete-origin-head", "repoint-origin-head-to-once", "change-remote-url"]) {
    withBox({ name: kind, ledger: "" }, (box, env) => {
      const ledger = join(box.home, "ledger.jsonl");
      box.repo.commit("note.txt", "x");
      const base = box.repo.git("rev-parse", "HEAD");
      box.repo.git("update-ref", "refs/remotes/origin/main", base);
      box.repo.git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
      box.repo.commit(
        "AGENTS.md",
        '## Orchestration\n\n- Repo-name: r\n- Review-options: {"post_cap_fix_review":"once"}\n',
      );
      const onceCommit = box.repo.git("rev-parse", "HEAD");
      box.repo.git("update-ref", "refs/remotes/origin/once", onceCommit);
      box.repo.git("reset", "--hard", base);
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
        lines(receipt({ base, head, review_families: ["claude"] }), ...rounds(3), capRow),
      );
      const argv = [
        ...flags({ "--base": base, "--head": head, "--repo-dir": "." }),
        "--final-review",
      ];
      const reloads: number[] = [];
      const before = readFileSync(ledger, "utf8");
      const res = runHooked(argv, env, {
        onReload: (a) => reloads.push(a),
        insideLock: (a) => {
          if (a !== 0) return;
          if (kind === "delete-origin-head")
            box.repo.git("symbolic-ref", "-d", "refs/remotes/origin/HEAD");
          else if (kind === "repoint-origin-head-to-once")
            box.repo.git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/once");
          else box.repo.git("remote", "set-url", "origin", "https://github.com/other/other.git");
        },
      });
      assert.ok(reloads.length >= 1, `${kind}: must reload`);
      const after = readFileSync(ledger, "utf8");
      // The repointed target turns the correction cycle on, which the engine answers itself.
      if (kind === "repoint-origin-head-to-once") {
        const expected = box.python(argv);
        assert.ok(res.status === "handled", JSON.stringify(res));
        assert.equal(res.stdout, expected.stdout, expected.stderr);
        assert.equal(res.exitCode, expected.status);
        assert.equal(after, readFileSync(ledger, "utf8"), `${kind}: Python writes the same`);
      } else assert.equal(res.status, "defer", `${kind}: must defer`);
      assert.equal(after, before, `${kind}: ledger must stay untouched`);
    });
  }
});

for (const stage of ["beforeLock", "insideLock"] as const) {
  void test(`gate index corruption at ${stage} defers without writes`, () => {
    const initial = lines(receipt());
    withBox(
      { name: "corrupt gate index", files: { "ledger.jsonl.gates.json": "{}" } },
      (box, env) => {
        const ledger = join(box.home, "ledger.jsonl");
        const index = `${ledger}.gates.json`;
        const corrupt = Buffer.from("{");
        // A writer resolving the index during a lock wait can leave the permanent lock file behind.
        if (stage === "insideLock") underReviewsLock(ledger, undefined, () => undefined);
        const before = box.state();
        const res = runHooked(flags(), env, {
          ...(stage === "beforeLock"
            ? { insideLock: () => assert.fail("a known invalid index must defer before locking") }
            : {
                onReload: () => assert.fail("the invalid index must be detected within the lock"),
              }),
          [stage]: () => writeFileSync(index, corrupt),
        });
        assert.deepEqual(res, {
          status: "defer",
          reason: "gate index is not a readable UTF-8 JSON object",
        });
        assert.deepEqual(readFileSync(index), corrupt);
        assert.deepEqual(readFileSync(ledger), Buffer.from(initial));
        assert.deepEqual(box.state(), { ...before, "home/ledger.jsonl.gates.json": "{" });
        if (stage === "beforeLock") {
          const py = box.python(flags());
          assert.equal(py.status, 0, py.stderr);
          assert.ok(py.stdout.split("\n").includes("note: invalid gate index entries ignored"));
          assert.equal(Object.hasOwn(box.state(), "home/ledger.jsonl.gates.json"), false);
        }
      },
    );
  });
}

for (const change of [
  { name: "invalid JSON", text: "{", reason: "gate index is not a readable UTF-8 JSON object" },
  {
    name: "matching hold",
    text: JSON.stringify({
      [`dispatch-check:r/${ref}`]: {
        gate: "dispatch-check",
        ref: `r/${ref}`,
        reason: "settings-mismatch",
        inputs: null,
        grants: {},
        followups: [],
      },
    }),
    reason: "a held dispatch-check awaits resolution",
  },
]) {
  void test(`gate-lock reread rejects ${change.name} before binding`, () => {
    withBox({ name: change.name, files: { "ledger.jsonl.gates.json": "{}" } }, (box, env) => {
      const ledger = join(box.home, "ledger.jsonl");
      const index = `${ledger}.gates.json`;
      const before = readFileSync(ledger);
      const after = Buffer.from(change.text);
      const res = runHooked(flags(), env, {
        beforeGateLock: () => writeFileSync(index, after),
        onReload: () => assert.fail("the gates lock must reject the index on the first attempt"),
      });
      assert.deepEqual(res, { status: "defer", reason: change.reason });
      assert.deepEqual(readFileSync(ledger), before);
      assert.deepEqual(readFileSync(index), after);
    });
  });
}

void test("unsafe gate-lock sidecar defers before any lock file is created", () => {
  withBox(
    {
      name: "unsafe gate-lock sidecar",
      files: { "ledger.jsonl.gates.json": "{}", "ledger.jsonl.gates.json.lock.sqlite-journal": "" },
    },
    (box, env) => {
      chmodSync(join(box.home, "ledger.jsonl.gates.json.lock.sqlite-journal"), 0o644);
      const before = box.state();
      const res = runHooked(flags(), env);
      assert.equal(res.status, "defer");
      assert.deepEqual(box.state(), before);
    },
  );
});
