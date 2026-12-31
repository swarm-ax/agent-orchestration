import assert from "node:assert/strict";
import fs, {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { requireNoOwnerDecision } from "../commands-routing/owner-answer.ts";
import { requireNoPendingGate } from "../commands-routing/record-state.ts";
import { createReadJournal, watchDispatchInputs, watchGatesIndex } from "./dispatch-ledger.ts";
import { requireNoPause } from "./pause-check.ts";

function makeTempDir(prefix: string): string {
  return realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
}

const VALID_GATE = (gate: string, ref: string) => ({
  gate,
  ref,
  reason: "settings-mismatch",
  inputs: null,
  grants: {},
  followups: [],
});

const UNRELATED_PLAN = [
  "Repo: other/repo",
  "## Current state",
  "| ID | State | Ref | Needs owner | Decisions |",
  "| --- | --- | --- | --- | --- |",
  '| A | pending | other/repo#123 | yes: Ship? | [{"at":"2026-01-01","question":"Ship?","text":"yes"}] |',
  "",
].join("\n");

void test("plans/ semantic verification keeps unrelated plan edits and fails closed on relevant/corrupt changes", () => {
  const root = makeTempDir("ao-plans-semantic-");
  try {
    const plansDir = join(root, "plans");
    mkdirSync(plansDir, { recursive: true });
    const otherPlan = join(plansDir, "other-repo-123.md");
    writeFileSync(otherPlan, "# Initial\n");

    const assets = new Map();
    const setupSelect = (ref = "github.com/acme/orchard#7") => {
      const journal = createReadJournal();
      requireNoOwnerDecision(
        { assets, plansDir, journal },
        { cwd: root, repoRoot: root, assetsPath: join(root, "assets.yaml"), env: {} },
        ref,
      );
      requireNoPause(plansDir, ref, "7", undefined, undefined, journal);
      return journal;
    };

    const missing = join(root, "missing");
    const jDir = createReadJournal();
    requireNoPause(missing, "cut", undefined, "cut", undefined, jDir);
    symlinkSync(plansDir, missing);
    assert.equal(jDir.verify(), false, "new symlink must not stand in for a missing directory");

    assert.equal(setupSelect().verify(), true);

    // Edit unrelated plan (even with Needs owner + Decisions for another repo) -> true!
    const jEditOther = setupSelect();
    writeFileSync(otherPlan, UNRELATED_PLAN);
    assert.equal(jEditOther.verify(), true, "unrelated plan edit must keep verify() === true");

    // Add another unrelated plan -> true!
    const jAddOther = setupSelect();
    writeFileSync(join(plansDir, "another-999.md"), "# Other\n");
    assert.equal(jAddOther.verify(), true, "unrelated plan add must keep verify() === true");

    // Delete unrelated plan -> true!
    const jDelOther = setupSelect();
    rmSync(join(plansDir, "another-999.md"));
    assert.equal(jDelOther.verify(), true, "unrelated plan delete must keep verify() === true");

    const explicit = createReadJournal();
    requireNoPause(plansDir, "A", undefined, undefined, otherPlan, explicit);
    writeFileSync(otherPlan, "# Changed explicit plan\n");
    assert.equal(explicit.verify(), false, "explicit plan must invalidate even without a hold");

    // Relevant pause added -> false!
    const jPause = setupSelect();
    writeFileSync(
      join(plansDir, "pause-target.md"),
      '## Current state\n<!-- orch:paused {"ref acme/orchard#7":"hold"} -->\n',
    );
    assert.equal(jPause.verify(), false, "relevant pause must invalidate");
    rmSync(join(plansDir, "pause-target.md"));

    // Relevant owner decision added -> false!
    const jOwner = setupSelect("https://github.com/acme/orchard/pull/7");
    writeFileSync(
      join(plansDir, "owner-target.md"),
      [
        "Repo: acme/orchard",
        "## Current state",
        "| ID | State | Ref | Needs owner | Decisions |",
        "| --- | --- | --- | --- | --- |",
        '| A | pending | #7 | yes: Ship? | [{"at":"2026-01-01","question":"Ship?","text":"yes"}] |',
        "",
      ].join("\n"),
    );
    assert.equal(jOwner.verify(), false, "relevant owner decision must invalidate");
    rmSync(join(plansDir, "owner-target.md"));

    // Corrupt/malformed pause record -> fail-closed false!
    const jBadPause = setupSelect();
    writeFileSync(otherPlan, "## Current state\n<!-- orch:paused not-json -->\n");
    assert.equal(jBadPause.verify(), false, "malformed pause marker must fail closed");

    // Non-UTF-8 file -> fail-closed false!
    writeFileSync(otherPlan, "# Clean\n");
    const jBadUtf8 = setupSelect();
    writeFileSync(otherPlan, Buffer.from([0xff, 0xfe, 0x0a]));
    assert.equal(jBadUtf8.verify(), false, "non-UTF-8 plan must fail closed");

    // Unreadable file -> fail-closed false!
    writeFileSync(otherPlan, "# Clean\n");
    const jUnreadable = setupSelect();
    chmodSync(otherPlan, 0o000);
    try {
      assert.equal(jUnreadable.verify(), false, "unreadable plan must fail closed");
    } finally {
      chmodSync(otherPlan, 0o644);
    }

    // Symlink swap -> fail-closed false!
    const jSymlink = setupSelect();
    const moved = join(root, "moved-plan.md");
    renameSync(otherPlan, moved);
    symlinkSync(moved, otherPlan);
    assert.equal(jSymlink.verify(), false, "symlink swap on plan must fail closed");
    rmSync(otherPlan);
    writeFileSync(otherPlan, "# Clean\n");

    // Dispatch inputs also accept unrelated plan edits and reject relevant pauses!
    const assetsPath = join(root, "assets.yaml");
    writeFileSync(assetsPath, "version: 1\n");
    const jDispOther = createReadJournal();
    watchDispatchInputs(jDispOther, { assetsPath, cwd: root, repoRoot: root, plansDir });
    requireNoPause(plansDir, "github.com/acme/orchard#7", "7", undefined, undefined, jDispOther);
    writeFileSync(otherPlan, UNRELATED_PLAN);
    assert.equal(jDispOther.verify(), true, "dispatch-check must keep unrelated plan edit");

    const jDispPause = createReadJournal();
    watchDispatchInputs(jDispPause, { assetsPath, cwd: root, repoRoot: root, plansDir });
    requireNoPause(plansDir, "github.com/acme/orchard#7", "7", undefined, undefined, jDispPause);
    writeFileSync(
      otherPlan,
      '## Current state\n<!-- orch:paused {"ref acme/orchard#7":"hold"} -->\n',
    );
    assert.equal(jDispPause.verify(), false, "dispatch-check must invalidate on relevant pause");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

void test(".gates.json semantic verification keeps unrelated ref updates and fails closed on same-ref/corrupt changes", () => {
  const root = makeTempDir("ao-gates-semantic-");
  try {
    const ledger = join(root, "ledger.jsonl");
    const index = `${ledger}.gates.json`;
    writeFileSync(ledger, "");
    const initial = {
      "select:other/#1": VALID_GATE("select", "other/#1"),
    };
    writeFileSync(index, JSON.stringify(initial));

    const absent = createReadJournal();
    rmSync(index);
    requireNoPendingGate(absent, ledger, "#7", () => "orchard");
    writeFileSync(index, JSON.stringify(initial));
    assert.equal(absent.verify(), false, "new select index needs the gate lock");

    const changed = createReadJournal();
    watchGatesIndex(changed, ledger, { gate: "select", repo: "other", ref: "#1" });
    writeFileSync(
      index,
      JSON.stringify({ "select:other/#1": { ...initial["select:other/#1"], reason: "other" } }),
    );
    assert.equal(changed.verify(), false, "changed target entry invalidates");
    writeFileSync(index, JSON.stringify(initial));

    // select: unchanged -> true
    const jSame = createReadJournal();
    requireNoPendingGate(jSame, ledger, "github.com/acme/orchard#7", () => "orchard");
    assert.equal(jSame.verify(), true);

    // select: unrelated ref added/updated -> true!
    const jOther = createReadJournal();
    requireNoPendingGate(jOther, ledger, "github.com/acme/orchard#7", () => "orchard");
    writeFileSync(
      index,
      JSON.stringify({
        ...initial,
        "select:other/#2": VALID_GATE("select", "other/#2"),
      }),
    );
    assert.equal(jOther.verify(), true, "unrelated .gates.json ref update must keep true (select)");

    // select: same (repo, ref) hold added -> false!
    const jHold = createReadJournal();
    requireNoPendingGate(jHold, ledger, "github.com/acme/orchard#7", () => "orchard");
    writeFileSync(
      index,
      JSON.stringify({
        ...initial,
        "select:orchard/github.com/acme/orchard#7": VALID_GATE(
          "select",
          "orchard/github.com/acme/orchard#7",
        ),
      }),
    );
    assert.equal(jHold.verify(), false, "same-ref select hold must invalidate");

    // select: corrupt JSON -> fail-closed false!
    writeFileSync(index, JSON.stringify(initial));
    const jCorrupt = createReadJournal();
    requireNoPendingGate(jCorrupt, ledger, "github.com/acme/orchard#7", () => "orchard");
    writeFileSync(index, "{");
    assert.equal(jCorrupt.verify(), false, "corrupt .gates.json must fail closed");

    // select: symlink swap -> fail-closed false!
    writeFileSync(index, JSON.stringify(initial));
    const jSym = createReadJournal();
    requireNoPendingGate(jSym, ledger, "github.com/acme/orchard#7", () => "orchard");
    const moved = join(root, "gates.moved.json");
    renameSync(index, moved);
    symlinkSync(moved, index);
    assert.equal(jSym.verify(), false, "symlink swap on .gates.json must fail closed");
    rmSync(index);
    writeFileSync(index, JSON.stringify(initial));

    // dispatch-check: unrelated ref update -> true!
    const jDispOther = createReadJournal();
    watchGatesIndex(jDispOther, ledger, {
      gate: "dispatch-check",
      repo: "orchard",
      ref: "github.com/acme/orchard#7",
    });
    writeFileSync(
      index,
      JSON.stringify({
        ...initial,
        "dispatch-check:other/#3": VALID_GATE("dispatch-check", "other/#3"),
      }),
    );
    assert.equal(
      jDispOther.verify(),
      true,
      "unrelated .gates.json ref update must keep true (dispatch-check)",
    );

    // dispatch-check: same (repo, ref) hold added -> false!
    const jDispHold = createReadJournal();
    watchGatesIndex(jDispHold, ledger, {
      gate: "dispatch-check",
      repo: "orchard",
      ref: "github.com/acme/orchard#7",
    });
    writeFileSync(
      index,
      JSON.stringify({
        ...initial,
        "dispatch-check:orchard/github.com/acme/orchard#7": VALID_GATE(
          "dispatch-check",
          "orchard/github.com/acme/orchard#7",
        ),
      }),
    );
    assert.equal(jDispHold.verify(), false, "same-ref dispatch-check hold must invalidate");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

void test("dispatch seals dangling and linked plan targets across the lock wait", (t) => {
  const root = makeTempDir("ao-plan-link-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const plansDir = join(root, "plans");
  mkdirSync(plansDir);
  const target = join(root, "target.md");
  symlinkSync(target, join(plansDir, "alias.md"));
  const watch = () => {
    const journal = createReadJournal();
    watchDispatchInputs(journal, {
      assetsPath: join(root, "assets.yaml"),
      cwd: root,
      repoRoot: root,
      plansDir,
    });
    requireNoPause(plansDir, "cut", undefined, "cut", undefined, journal);
    return journal;
  };
  assert.equal(watch().verify(), true);
  const dangling = watch();
  writeFileSync(target, "# Plan\n");
  assert.equal(dangling.verify(), false);
  const linked = watch();
  writeFileSync(target, "# Updated\n");
  assert.equal(linked.verify(), false);
});

void test("select rejects malformed unrelated entries after reading a valid index", (t) => {
  const root = makeTempDir("ao-invalid-entry-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ledger = join(root, "ledger.jsonl");
  const index = ledger + ".gates.json";
  writeFileSync(ledger, "");
  const initial = { "select:other/#1": VALID_GATE("select", "other/#1") };
  writeFileSync(index, JSON.stringify(initial));
  const journal = createReadJournal();
  requireNoPendingGate(journal, ledger, "#7", () => "orchard");
  writeFileSync(index, JSON.stringify({ ...initial, bad_entry: 123 }));
  assert.equal(journal.verify(), false);
});

for (const added of [false, true]) {
  void test(`coarse timestamps cannot hide a plan ${added ? "addition" : "same-size edit"}`, (t) => {
    const root = makeTempDir("ao-coarse-");
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const file = join(root, "plan.md");
    const pause = '## Current state\n<!-- orch:paused {"ref acme/orchard#7":"hold"} -->\n';
    if (!added) writeFileSync(file, pause.replace("#7", "#8"));
    const journal = createReadJournal();
    requireNoPause(root, "github.com/acme/orchard#7", "7", undefined, undefined, journal);
    const path = added ? root : file;
    const stat = fs.lstatSync(path, { bigint: true });
    writeFileSync(file, pause);
    const original = fs.lstatSync;
    const mock = t.mock.method(fs, "lstatSync", (target: fs.PathLike, options: fs.StatOptions) =>
      target === path ? stat : original(target, options),
    );
    const descriptor = t.mock.method(fs, "fstatSync", () => stat);
    syncBuiltinESMExports();
    try {
      assert.equal(journal.verify(), false);
    } finally {
      mock.mock.restore();
      descriptor.mock.restore();
      syncBuiltinESMExports();
    }
  });
}
