import assert from "node:assert/strict";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { guard, LOCK } from "../../../tooling/parity/board-reconcile-faults.ts";
import {
  ALPHA,
  assertCleanDefer,
  assertParity,
  type Fixture,
  forge,
  ghStub,
  NOW,
  openStates,
  plan,
  PREFERENCE,
  runPair,
} from "../../../tooling/parity/board-reconcile-fixture.ts";
import { runBoard } from "./entry.ts";

const PLAIN = "version: 1\n";
const CREATED = "2026-03-01T00:00:00Z";
const RUN = ["--reconcile", "--now", NOW];
const FORGE = ["--reconcile", "--forge-repo", "acme/widgets", "--now", NOW];
const FAILURE =
  '{"ts":"2026-03-19T10:00:00+00:00","event":"failure","repo":"acme/widgets","run_id":"r"}\n';
const noIssues = ghStub(`if (q.includes("states:OPEN")) console.log(JSON.stringify({ data: {
  repository: { issues: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } } }));
else process.exit(1);`);
const fresh = JSON.stringify({
  "acme/widgets": { "1": { state: "open", ts: NOW, created_at: CREATED } },
});
const stale = fresh.replace(NOW, "2026-03-01T00:00:00+00:00");
const rootRun = process.getuid?.() === 0;

const readOnly = (home: string): void => {
  chmodSync(home, 0o555);
};
const emptyJournal = (home: string): void => {
  for (const suffix of ["", "-journal"])
    writeFileSync(join(home, LOCK + suffix), "", { mode: 0o600 });
};

void test("a state directory that cannot be written still answers as Python does", (t) => {
  if (rootRun) return t.skip("root writes to every directory");
  const cases: [string, Fixture][] = [
    ["preference", { assets: PREFERENCE, plans: ALPHA }],
    ["ledger failure", { assets: PLAIN, ledger: FAILURE }],
    ["stale cached ref", { assets: PREFERENCE, plans: ALPHA, cache: stale }],
    [
      "fresh cached ref the forge confirms",
      { assets: PREFERENCE, plans: ALPHA, cache: fresh, gh: forge(openStates(CREATED)) },
    ],
    [
      "state seen but not stored",
      { assets: PREFERENCE, plans: ALPHA, gh: forge(openStates(CREATED)) },
    ],
  ];
  for (const [name, fixture] of cases) assertParity(RUN, { ...fixture, prepare: readOnly }, name);
  const prepare = (home: string): void => {
    guard(home).close();
    readOnly(home);
  };
  assertParity(
    RUN,
    { assets: PREFERENCE, plans: ALPHA, cache: fresh, prepare },
    "fresh cached ref with a lock that opens",
  );
});

void test("a state directory that cannot be written defers what Python answers otherwise", (t) => {
  if (rootRun) return t.skip("root writes to every directory");
  const base = { plans: ALPHA, prepare: readOnly };
  for (const assets of [PLAIN, PREFERENCE]) {
    assertCleanDefer(FORGE, { ...base, assets, gh: noIssues }, "signature observations");
    assertCleanDefer(RUN, { ...base, assets, cache: fresh }, "fresh cached ref");
  }
});

void test("an empty lock with an empty journal keeps the reconciliation native", () => {
  const cases: [string, Fixture][] = [
    ["no refs", { assets: PLAIN, plans: { "a.md": plan("acme/widgets", []) } }],
    ["no assets", { plans: { "a.md": plan("acme/widgets", []) } }],
    ["fresh ref", { assets: PLAIN, plans: ALPHA, cache: fresh }],
  ];
  for (const [name, fixture] of cases)
    assertParity(RUN, { ...fixture, prepare: emptyJournal }, name);
});

void test("a forge lock held throughout defers instead of dropping a note", () => {
  const cases: [string, string[], Fixture][] = [
    ["signature observations", FORGE, { plans: ALPHA, gh: noIssues }],
    ["fresh cached ref", RUN, { plans: ALPHA, cache: fresh }],
  ];
  for (const assets of [PLAIN, PREFERENCE])
    for (const [name, args, fixture] of cases)
      assert.deepEqual(
        runPair(args, { ...fixture, assets, fault: "busy" }).tsRes,
        { status: "defer", reason: "lock is unusable or busy" },
        name,
      );
});

const KNOWN = '{"acme/widgets": {}}';
const lag = forge(openStates(CREATED).replace("OPEN", "CLOSED"));
const present = (home: string): void => guard(home).close();
/** What the cache could not keep, as Python reports it, for every way the save can fail. */
void test("a cache that cannot be saved is reported as Python does", (t) => {
  const base = { plans: ALPHA, gh: noIssues };
  const note = "note: forge reconciliation incomplete for acme/widgets\n";
  for (const assets of [PLAIN, PREFERENCE])
    for (const prepare of [undefined, present]) {
      const at = { ...base, assets, ...(prepare === undefined ? {} : { prepare }) };
      const name = `${assets} ${prepare === undefined ? "absent" : "present"}`;
      for (const args of [FORGE, [...FORGE, "--json"]]) {
        const late = assertParity(args, { ...at, fault: "late" }, `late ${name}`);
        const full = assertParity(
          args,
          { ...at, cache: KNOWN, fault: "replace" },
          `replace ${name}`,
        );
        if (args === FORGE) for (const out of [late, full]) assert.ok(out.includes(note), out);
      }
    }
  const claimed = {
    plans: {
      "a.md": ALPHA["a.md"].replace(
        "## Current state\n",
        "## Current state\n\n- Owner thread: t-1\n",
      ),
    },
    assets: PREFERENCE,
    gh: lag,
  };
  for (const fault of ["late", "replace"] as const) {
    assertParity(["--nudge", "--now", NOW], { ...claimed, fault }, `claim ${fault}`);
    assertParity(["--mine", "t-1", "--now", NOW], { ...claimed, fault }, `owner ${fault}`);
    assertParity(
      [...FORGE, "--publish", "out.json"],
      { ...base, assets: PLAIN, cache: KNOWN, fault },
      `publish ${fault}`,
    );
  }
  if (rootRun) return t.skip("root writes to every directory");
  const prepare = (home: string): void => {
    present(home);
    readOnly(home);
  };
  for (const assets of [PLAIN, PREFERENCE]) {
    const out = assertParity(FORGE, { ...base, assets, cache: KNOWN, prepare }, "read-only");
    assert.ok(out.includes(note), out);
  }
});

void test("a held forge lock with nothing to report leaves the answer and the cache alone", () => {
  assertParity(RUN, { assets: PREFERENCE, plans: ALPHA, fault: "busy" }, "held lock");
});

void test("board --reconcile saves the archive summary and frees the lock it held", (t) => {
  const box = mkdtempSync(join(tmpdir(), "board-rec-summary-"));
  t.after(() => rmSync(box, { recursive: true, force: true }));
  const home = join(box, "home");
  const cache = join(box, "cache");
  mkdirSync(home);
  mkdirSync(cache, { mode: 0o700 });
  const assetsPath = join(home, "assets.yaml");
  writeFileSync(assetsPath, PLAIN);
  const archive = join(home, "ledger.jsonl.archive-0000000000000001");
  writeFileSync(archive, FAILURE);
  const old = new Date(Date.now() - 86_400_000);
  utimesSync(archive, old, old);
  mkdirSync(join(home, "plans"));
  writeFileSync(join(home, "plans", "a.md"), ALPHA["a.md"]);
  writeFileSync(join(home, "gh"), noIssues, { mode: 0o755 });
  guard(home).close();
  // Past the cache's racy-stat window, so the archive's lines may be saved.
  const later = Date.now() + 10_000;
  t.mock.method(Date, "now", () => later);
  const env = {
    PATH: `${home}:${process.env.PATH ?? ""}`,
    HOME: home,
    LANG: "C.UTF-8",
    XDG_CACHE_HOME: cache,
  };
  const result = runBoard(FORGE, { cwd: box, assetsPath, home, env });
  assert.equal(result.status, "handled", JSON.stringify(result));
  assert.equal(readdirSync(join(cache, "agent-orchestration", "ledger-summary")).length, 1);
  const db = new DatabaseSync(join(home, LOCK));
  try {
    db.exec("BEGIN EXCLUSIVE");
  } finally {
    db.close();
  }
});
