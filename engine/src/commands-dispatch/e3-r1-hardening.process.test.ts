// Round-1 review hardening tests for PR #2041 (F1-F6):
// Reproduces each finding through real `runDispatchCheck`, comparing fast(S0->S1), fresh(S1), and Python(S1).
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { guardDefer } from "../../tooling/parity/write-guard.ts";
import { holdLockDb } from "../commands/shared/lock-db.ts";
import { cleanRef } from "../projection/clean-ref.ts";
import { runDispatchCheck } from "./entry.ts";
import {
  assets,
  flags,
  identity,
  lines,
  NOW,
  pause,
  paused,
  receipt,
  ref,
  round,
  rounds,
  sandbox,
  type Case,
  type Checkout,
  type Fields,
  type Sandbox,
} from "./verdict-harness.process.test.ts";

const handedOff = { _AO_HANDED_OFF: "1" };
const ORCH = join(
  new URL("../../../", import.meta.url).pathname,
  "skills/agent-orchestration/scripts/orch.py",
);
const imp = (over: Fields = {}): Fields => receipt({ role: "implementer", ...over });
const heldGate = JSON.stringify({
  [`dispatch-check:r/${ref}`]: {
    gate: "dispatch-check",
    ref: `r/${ref}`,
    reason: "settings-mismatch",
    inputs: "0".repeat(64),
    grants: {},
    retry_after: null,
    followups: [],
  },
});
const emergencyCatalog =
  "models:\n  - id: claude-opus-5-5\n    family: claude\n    cost: emergency\n";

function setupFinalRepo(repo: Checkout): { base: string; head: string } {
  repo.commit("note.txt", "x");
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  repo.git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  const base = repo.git("rev-parse", "HEAD");
  repo.commit("note.txt", "y");
  return { base, head: repo.git("rev-parse", "HEAD") };
}

function makeFinalContent(range: { base: string; head: string }): string {
  const capRow = {
    event: "review-cap",
    repo: "r",
    ref: cleanRef(ref),
    decision: "final-review",
    ts: "2026-03-02T10:00:00+00:00",
    ...range,
    cycle: "c".repeat(32),
    ref_identity: identity,
    host_id: "h",
    skill_version: "1.0.0",
    idempotency_key: "1".repeat(32),
  };
  return lines(receipt({ ...range, review_families: ["claude"] }), ...rounds(3), capRow);
}

function runDiff(
  spec: Case,
  args: string[],
  injectAt: "onLedgerRead" | "beforeLock" | "insideLock",
  mutate: (box: Sandbox) => void,
  opts: { disjoint?: boolean; final?: boolean } = {},
): void {
  const base = realpathSync(mkdtempSync("/tmp/dispatch-e3-r1-"));
  try {
    mkdirSync(join(base, "fast"));
    mkdirSync(join(base, "fresh"));
    let range = { base: "", head: "" };
    const effectiveSpec: Case =
      opts.final === true
        ? {
            ...spec,
            prepare: (repo) => {
              range = setupFinalRepo(repo);
            },
          }
        : spec;
    const fastBox = sandbox(effectiveSpec, join(base, "fast"));
    const freshBox = sandbox(effectiveSpec, join(base, "fresh"));
    let runArgs = args;
    if (opts.final === true) {
      const content = makeFinalContent(range);
      writeFileSync(join(fastBox.home, "ledger.jsonl"), content);
      writeFileSync(join(freshBox.home, "ledger.jsonl"), content);
      runArgs = [...flags({ "--base": range.base, "--head": range.head }), "--final-review"];
    } else if (spec.before !== undefined) {
      fastBox.python(spec.before);
      freshBox.python(spec.before);
    }
    mutate(freshBox);
    const st = { injected: false, reloads: 0, readsInsideLock: 0 };
    const fire = () => {
      if (st.injected) return;
      st.injected = true;
      mutate(fastBox);
    };
    const fast = guardDefer(["dispatch-check", ...runArgs], () =>
      runDispatchCheck(
        runArgs,
        {
          cwd: fastBox.cwd,
          assetsPath: fastBox.env.AGENT_ORCHESTRATION_ASSETS,
          repoRoot: fastBox.work,
          env: fastBox.env,
        },
        {
          onLedgerRead: (inside) => {
            if (inside) st.readsInsideLock++;
            if (injectAt === "onLedgerRead") fire();
          },
          beforeLock: () => {
            if (injectAt === "beforeLock") fire();
          },
          insideLock: () => {
            if (injectAt === "insideLock") fire();
          },
          onReload: () => {
            st.reloads++;
          },
        },
      ),
    );
    const fresh = runDispatchCheck(runArgs, {
      cwd: freshBox.cwd,
      assetsPath: freshBox.env.AGENT_ORCHESTRATION_ASSETS,
      repoRoot: freshBox.work,
      env: freshBox.env,
    });
    assert.equal(st.injected, true, `hook ${injectAt} must have fired`);
    assert.equal(st.readsInsideLock, 0, "must not scan ledger inside lock");
    assert.equal(
      fast.status,
      fresh.status,
      `fast=${JSON.stringify(fast)} fresh=${JSON.stringify(fresh)}`,
    );
    const viewOf = (b: Sandbox) =>
      injectAt === "insideLock" && fast.status === "defer"
        ? Object.fromEntries(Object.entries(b.state()).filter(([k]) => !k.endsWith(".lock.sqlite")))
        : b.state();
    if (fast.status === "handled" && fresh.status === "handled") {
      assert.deepEqual(
        [fast.exitCode, fast.stdout, fast.stderr],
        [fresh.exitCode, fresh.stdout, fresh.stderr],
      );
      assert.deepEqual(fastBox.state(), freshBox.state());
    } else {
      assert.deepEqual(viewOf(fastBox), viewOf(freshBox), "defer must leave state identical");
      const [pyFast, pyFresh] = [fastBox.python(runArgs), freshBox.python(runArgs)];
      assert.deepEqual(
        [pyFast.status, pyFast.stdout, pyFast.stderr],
        [pyFresh.status, pyFresh.stdout, pyFresh.stderr],
      );
      assert.deepEqual(viewOf(fastBox), viewOf(freshBox));
    }
    if (opts.disjoint === true) assert.equal(st.reloads, 0, "disjoint write must have 0 reloads");
    else assert.ok(st.reloads >= 1, "mutation must trigger reload");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

await test("F1: assets.yaml max_rounds, plans/p.md, and plans/p.threads.json during onLedgerRead are caught", () => {
  const planText = paused("plan", "#12")["plans/p.md"] ?? "";
  runDiff(
    { name: "f1-assets", ledger: lines(receipt(), ...rounds(2)), env: handedOff },
    flags(),
    "onLedgerRead",
    (b) =>
      writeFileSync(
        join(b.home, "assets.yaml"),
        assets.replace("never", "never\n  review:\n    max_rounds: 2"),
      ),
  );
  runDiff(
    { name: "f1-pause", ledger: lines(receipt()), env: handedOff },
    flags(),
    "onLedgerRead",
    (b) => {
      mkdirSync(join(b.home, "plans"), { recursive: true });
      writeFileSync(join(b.home, "plans/p.md"), planText);
    },
  );
  runDiff(
    {
      name: "f1-threads",
      ledger: lines(receipt()),
      files: { "plans/p.md": planText.replace("<!-- orch:paused", "<!-- x") },
      env: handedOff,
    },
    flags(),
    "onLedgerRead",
    (b) => writeFileSync(join(b.home, "plans/p.threads.json"), "{bad"),
  );
});

await test("F2: catalog.local.yaml appearing next to assets.yaml between preload and lock is caught", () => {
  runDiff(
    { name: "f2-cat", ledger: lines(receipt()), env: handedOff },
    flags(),
    "beforeLock",
    (b) => writeFileSync(join(b.home, "catalog.local.yaml"), emergencyCatalog),
  );
});

await test("F3: git remote URL changed in .git/config between preload and lock is caught", () => {
  runDiff(
    { name: "f3-remote", ledger: lines(receipt()), env: handedOff },
    flags(),
    "beforeLock",
    (b) => b.repo.git("remote", "set-url", "origin", "https://github.com/o/other.git"),
  );
});

await test("F3: final-review policy commit on another branch (without touching HEAD) and refs/remotes/*/HEAD are caught", () => {
  runDiff(
    { name: "f3-branch", ledger: "", env: handedOff },
    flags(),
    "beforeLock",
    (box) => {
      const parent = box.repo.git("rev-parse", "HEAD");
      const blob = spawnSync("git", ["-C", box.work, "hash-object", "-w", "--stdin"], {
        input:
          '## Orchestration\n\n- Repo-name: r\n- Review-options: {"post_cap_fix_review":"once"}\n',
        encoding: "utf8",
        env: box.env,
      }).stdout.trim();
      const tree = spawnSync("git", ["-C", box.work, "mktree"], {
        input: `100644 blob ${blob}\tAGENTS.md\n`,
        encoding: "utf8",
        env: box.env,
      }).stdout.trim();
      box.repo.git(
        "update-ref",
        "refs/heads/other-policy",
        box.repo.git("commit-tree", tree, "-p", parent, "-m", "p"),
      );
    },
    { final: true },
  );
  runDiff(
    { name: "f3-remote-head", ledger: "", env: handedOff },
    flags(),
    "beforeLock",
    (box) => box.repo.git("symbolic-ref", "-d", "refs/remotes/origin/HEAD"),
    { final: true },
  );
});

await test("F3: linked worktree commondir remote and branch ref changes are caught", () => {
  const base = realpathSync(mkdtempSync("/tmp/dispatch-e3-wt-"));
  try {
    mkdirSync(join(base, "fast"));
    mkdirSync(join(base, "fresh"));
    const makeWt = (dir: string) => {
      const box = sandbox({ name: "wt", ledger: lines(receipt()), env: handedOff }, dir);
      box.repo.commit("seed.txt", "1");
      const wtPath = join(dir, "linked-wt");
      box.repo.git("worktree", "add", "-q", "-b", "wt-branch", wtPath);
      return { box, wtPath };
    };
    const fast = makeWt(join(base, "fast"));
    const fresh = makeWt(join(base, "fresh"));
    const mutate = (box: Sandbox) =>
      box.repo.git("remote", "set-url", "origin", "https://github.com/o/other.git");
    mutate(fresh.box);
    const st = { injected: false, reloads: 0 };
    const args = flags();
    const fastRes = runDispatchCheck(
      args,
      {
        cwd: fast.wtPath,
        assetsPath: fast.box.env.AGENT_ORCHESTRATION_ASSETS,
        repoRoot: fast.wtPath,
        env: fast.box.env,
      },
      {
        beforeLock: () => {
          if (st.injected) return;
          st.injected = true;
          mutate(fast.box);
        },
        onReload: () => {
          st.reloads++;
        },
      },
    );
    const freshRes = runDispatchCheck(args, {
      cwd: fresh.wtPath,
      assetsPath: fresh.box.env.AGENT_ORCHESTRATION_ASSETS,
      repoRoot: fresh.wtPath,
      env: fresh.box.env,
    });
    assert.equal(st.injected, true);
    assert.ok(st.reloads >= 1, "commondir config change must trigger reload");
    assert.equal(fastRes.status, freshRes.status);
    assert.equal(fastRes.status, "defer");
    const runPy = (wt: { box: Sandbox; wtPath: string }) =>
      spawnSync("python3", [ORCH, "dispatch-check", ...args], {
        cwd: wt.wtPath,
        encoding: "utf8",
        env: wt.box.env,
      });
    const [pyFast, pyFresh] = [runPy(fast), runPy(fresh)];
    assert.deepEqual([pyFast.status, pyFast.stdout], [pyFresh.status, pyFresh.stdout]);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

await test("F3: >128 loose refs defers fail-closed on final-review and GIT_DIR defers", () => {
  const base = realpathSync(mkdtempSync("/tmp/dispatch-e3-refs-"));
  try {
    let range = { base: "", head: "" };
    const box = sandbox(
      {
        name: "many-refs",
        ledger: "",
        env: handedOff,
        prepare: (repo) => {
          range = setupFinalRepo(repo);
          const head = repo.git("rev-parse", "HEAD");
          const refsDir = join(repo.work, ".git/refs/heads/bulk");
          mkdirSync(refsDir, { recursive: true });
          for (let i = 0; i < 135; i++) writeFileSync(join(refsDir, `r${i}`), `${head}\n`);
        },
      },
      base,
    );
    writeFileSync(join(box.home, "ledger.jsonl"), makeFinalContent(range));
    const finalArgs = [...flags({ "--base": range.base, "--head": range.head }), "--final-review"];
    const res = runDispatchCheck(finalArgs, {
      cwd: box.cwd,
      assetsPath: box.env.AGENT_ORCHESTRATION_ASSETS,
      repoRoot: box.work,
      env: box.env,
    });
    assert.equal(res.status, "defer", "final-review with >128 loose refs must defer fail-closed");
    const envDefer = runDispatchCheck(flags(), {
      cwd: box.cwd,
      assetsPath: box.env.AGENT_ORCHESTRATION_ASSETS,
      repoRoot: box.work,
      env: { ...box.env, GIT_DIR: join(box.work, ".git") },
    });
    assert.equal(envDefer.status, "defer", "GIT_DIR must defer fail-closed");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

await test("F4: rows unparseable by engine (\\u0000, NaN, 400-digit int) defer instead of rc 1 refusal", () => {
  const baseRow = JSON.stringify(receipt());
  const variants: [string, string][] = [
    ["NUL", baseRow.replace('"task_shape":"x"', '"task_shape":"a\\u0000b"')],
    ["NaN", baseRow.replace('"quota_reason_mask":0', '"quota_reason_mask":NaN')],
    [
      "400-digit",
      baseRow.replace('"quota_reason_mask":0', `"quota_reason_mask":1${"0".repeat(399)}`),
    ],
  ];
  for (const [label, rawLine] of variants) {
    for (const inArchive of [false, true]) {
      const base = realpathSync(mkdtempSync("/tmp/dispatch-e3-f4-"));
      try {
        const files: Record<string, string> = inArchive
          ? { "ledger.jsonl.archive-0000000000000001": `${rawLine}\n`, "ledger.jsonl": "" }
          : { "ledger.jsonl": `${rawLine}\n` };
        const box = sandbox({ name: label, files, env: handedOff }, base);
        const before = box.state();
        const actual = runDispatchCheck(flags(), {
          cwd: box.cwd,
          assetsPath: box.env.AGENT_ORCHESTRATION_ASSETS,
          repoRoot: box.work,
          env: box.env,
        });
        assert.equal(
          actual.status,
          "defer",
          `${label} archive=${inArchive}: ${JSON.stringify(actual)}`,
        );
        assert.deepEqual(box.state(), before, "defer must write nothing");
        assert.equal(box.python(flags()).status, 0, `Python ok for ${label}`);
      } finally {
        rmSync(base, { recursive: true, force: true });
      }
    }
  }
});

await test("F5: new .order and .rollup side files appearing under lock trigger reload and defer", () => {
  for (const s of [".order", ".rollup-0001"])
    runDiff(
      { name: `f5-${s}`, ledger: lines(receipt()), before: flags(), env: handedOff },
      flags(),
      "insideLock",
      (b) => writeFileSync(join(b.home, `ledger.jsonl${s}`), ""),
    );
});

await test("F6: under-lock checks catch mutations arriving after reviews.lock.sqlite is acquired", () => {
  const cases: [string, Case, (b: Sandbox) => void][] = [
    [
      "assets",
      { name: "f6-assets", ledger: lines(receipt(), ...rounds(2)), env: handedOff },
      (b) =>
        writeFileSync(
          join(b.home, "assets.yaml"),
          assets.replace("never", "never\n  review:\n    max_rounds: 2"),
        ),
    ],
    [
      "gates",
      { name: "f6-gates", ledger: lines(receipt()), env: handedOff },
      (b) => writeFileSync(join(b.home, "ledger.jsonl.gates.json"), heldGate),
    ],
    [
      "catalog",
      { name: "f6-cat", ledger: lines(receipt()), env: handedOff },
      (b) => writeFileSync(join(b.home, "catalog.local.yaml"), emergencyCatalog),
    ],
  ];
  for (const [, spec, mutate] of cases) runDiff(spec, flags(), "insideLock", mutate);
});

await test("F6: real two-process reviews.lock.sqlite contention catches assets.yaml edit with zero hooks", async () => {
  const base = realpathSync(mkdtempSync("/tmp/dispatch-e3-f6-proc-"));
  try {
    mkdirSync(join(base, "a"));
    mkdirSync(join(base, "b"));
    const spec: Case = { name: "f6-proc", ledger: lines(receipt(), ...rounds(2)), env: handedOff };
    const [side, oracle] = [sandbox(spec, join(base, "a")), sandbox(spec, join(base, "b"))];
    const lowerAssets = assets.replace("never", "never\n  review:\n    max_rounds: 2");
    writeFileSync(join(oracle.home, "assets.yaml"), lowerAssets);
    const started = join(base, "started");
    const entry = new URL("entry.ts", import.meta.url).href;
    const args = flags();
    const call = [
      args,
      {
        cwd: side.work,
        assetsPath: side.env.AGENT_ORCHESTRATION_ASSETS,
        repoRoot: side.work,
        env: side.env,
      },
    ];
    const script = `import { runDispatchCheck } from ${JSON.stringify(entry)};
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(started)}, "");
process.stdout.write(runDispatchCheck(...${JSON.stringify(call)}).status);`;
    const held = holdLockDb(
      `${realpathSync.native(join(side.home, "ledger.jsonl"))}.reviews.lock.sqlite`,
    );
    let output = "";
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], { env: side.env });
    child.stdout.on("data", (c: Buffer) => {
      output += c.toString("utf8");
    });
    const closed = new Promise<void>((r) => child.on("close", () => r()));
    for (let i = 0; !existsSync(started) && i < 600; i++) pause(50);
    pause(400);
    writeFileSync(join(side.home, "assets.yaml"), lowerAssets);
    held.release();
    await closed;
    assert.equal(output, "defer", "waiting child must catch assets.yaml edit and defer");
    const [pyChild, pyOracle] = [side.python(args), oracle.python(args)];
    assert.notEqual(pyOracle.status, 0);
    assert.deepEqual([pyChild.status, pyChild.stdout], [pyOracle.status, pyOracle.stdout]);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

await test("F6: differential matrix cells for implementer, bound receipt, and final review", () => {
  const add = (row: Fields) => (b: Sandbox) =>
    appendFileSync(join(b.home, "ledger.jsonl"), lines(row));
  const noise = add({ event: "usage", ts: NOW, tokens: 1 });
  const cells: [Case, (b: Sandbox) => void, { disjoint?: boolean; final?: boolean }][] = [
    [{ name: "f6-imp-dis", ledger: lines(imp()), env: handedOff }, noise, { disjoint: true }],
    [
      { name: "f6-imp-cap", ledger: lines(imp(), ...rounds(2)), env: handedOff },
      add(round({ ref: cleanRef(ref), run_id: "r3", round: 3, outcome: "findings" })),
      {},
    ],
    [
      { name: "f6-bound-rev", ledger: lines(receipt()), before: flags(), env: handedOff },
      noise,
      { disjoint: true },
    ],
    [
      { name: "f6-bound-imp", ledger: lines(imp()), before: flags(), env: handedOff },
      noise,
      { disjoint: true },
    ],
    [
      { name: "f6-bound-sh", ledger: lines(receipt()), before: flags(), env: handedOff },
      add(round({ repo: "other", ref: "#12", run_id: "r-sh", ref_identity: undefined })),
      {},
    ],
    [{ name: "f6-fin-dis", ledger: "", env: handedOff }, noise, { disjoint: true, final: true }],
    [
      { name: "f6-fin-claim", ledger: "", env: handedOff },
      add({
        event: "review-cap",
        repo: "r",
        ref: cleanRef(ref),
        decision: "final-review",
        ts: NOW,
        worker_run: "run-other",
        selection: "sel-other",
        cycle: "c".repeat(32),
        ref_identity: identity,
      }),
      { final: true },
    ],
  ];
  for (const [spec, mutate, opts] of cells) runDiff(spec, flags(), "insideLock", mutate, opts);
});
