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

import {
  ALPHA,
  assertCleanDefer,
  assertParity,
  type Fixture,
  flowReply,
  forge,
  ghStub,
  NOW,
  openStates,
  plan,
  PREFERENCE,
  runPair,
} from "../../../tooling/parity/board-reconcile-fixture.ts";
import { guard, LOCK } from "../../../tooling/parity/fixtures/board-reconcile-faults.ts";
import { runBoard } from "./entry.ts";

const PLAIN = "version: 1\n";
const CREATED = "2026-03-01T00:00:00Z";
const RUN = ["--reconcile", "--now", NOW];
const FORGE = ["--reconcile", "--forge-repo", "acme/widgets", "--now", NOW];
const NOTE = "note: forge reconciliation incomplete for acme/widgets\n";
const KNOWN = '{"acme/widgets": {}}';
const EMPTY_PLAN = { "a.md": plan("acme/widgets", []) };
const FAILURE =
  '{"ts":"2026-03-19T10:00:00+00:00","event":"failure","repo":"acme/widgets","run_id":"r"}\n';
const noIssues = ghStub(`if (q.includes("states:OPEN")) console.log(JSON.stringify({ data: {
  repository: { issues: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } } }));
else process.exit(1);`);
const stateAndNoIssues = ghStub(`if (q.includes("issueOrPullRequest")) {${openStates(CREATED)}}
else if (q.includes("states:OPEN")) console.log(JSON.stringify({ data: {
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
const present = (home: string): void => guard(home).close();
const readOnlyWithLock = (home: string): void => {
  present(home);
  readOnly(home);
};
const emptyJournal = (home: string): void => {
  for (const suffix of ["", "-journal"])
    writeFileSync(join(home, LOCK + suffix), "", { mode: 0o600 });
};

// #3609 Case 1: no cache, 0555 dir with valid 0600 lock, 1 pending ref, 0 sig issues, flow fails.
void test("case 1: unsaved state in a 0555 directory raises no signature note", (t) => {
  if (rootRun) return t.skip("root writes to every directory");
  for (const assets of [PLAIN, PREFERENCE]) {
    const res = runPair(FORGE, {
      assets,
      plans: ALPHA,
      gh: stateAndNoIssues,
      prepare: readOnlyWithLock,
    });
    assert.equal(res.tsRes.status, "handled", assets);
    assert.equal(res.tsRes.exitCode, 0, assets);
    assert.equal(res.pyRes.status, 0, assets);
    assert.equal(res.tsCache, undefined, assets);
    assert.equal(res.pyCache, undefined, assets);
    assert.ok(!res.tsRes.stdout.includes(NOTE), res.tsRes.stdout);
    assert.equal(
      res.tsRes.stdout.replaceAll(res.tsHome, "<HOME>"),
      res.pyRes.stdout.replaceAll(res.pyHome, "<HOME>"),
      assets,
    );
  }
});

// #3609 Case 2: same, writable directory, every cache replace fails with ENOSPC.
void test("case 2: unsaved state under ENOSPC on every replace raises no signature note", () => {
  for (const assets of [PLAIN, PREFERENCE]) {
    const res = runPair(FORGE, {
      assets,
      plans: ALPHA,
      gh: stateAndNoIssues,
      prepare: present,
      fault: "replace",
    });
    assert.equal(res.tsRes.status, "handled", assets);
    assert.equal(res.tsRes.exitCode, 0, assets);
    assert.equal(res.pyRes.status, 0, assets);
    assert.equal(res.tsCache, undefined, assets);
    assert.equal(res.pyCache, undefined, assets);
    assert.ok(!res.tsRes.stdout.includes(NOTE), res.tsRes.stdout);
    assert.equal(
      res.tsRes.stdout.replaceAll(res.tsHome, "<HOME>"),
      res.pyRes.stdout.replaceAll(res.pyHome, "<HOME>"),
      assets,
    );
  }
});

// #3609 Case 3: signature replace succeeds, flow replace fails -> signatures saved, no note.
void test("case 3: flow replace failure preserves saved signatures without a signature note", () => {
  for (const assets of [PLAIN, PREFERENCE]) {
    const res = runPair(FORGE, {
      assets,
      plans: EMPTY_PLAN,
      cache: KNOWN,
      gh: noIssues,
      prepare: present,
      fault: "replace-large",
    });
    assert.equal(res.tsRes.status, "handled", assets);
    assert.equal(res.tsRes.exitCode, 0, assets);
    assert.equal(res.pyRes.status, 0, assets);
    assert.equal(res.tsCache, `${KNOWN}\n`, assets);
    assert.equal(res.pyCache, `${KNOWN}\n`, assets);
    assert.ok(!res.tsRes.stdout.includes(NOTE), res.tsRes.stdout);
    assert.equal(
      res.tsRes.stdout.replaceAll(res.tsHome, "<HOME>"),
      res.pyRes.stdout.replaceAll(res.pyHome, "<HOME>"),
      assets,
    );
  }
});

// #3609 Case 4: signature replace fails, flow replace succeeds -> signature note, flow saved.
void test("case 4: signature replace failure emits note and still saves issue flow", () => {
  for (const assets of [PLAIN, PREFERENCE]) {
    const res = runPair(FORGE, {
      assets,
      plans: EMPTY_PLAN,
      cache: KNOWN,
      gh: noIssues,
      prepare: present,
      fault: "replace-first",
    });
    assert.equal(res.tsRes.status, "handled", assets);
    assert.equal(res.tsRes.exitCode, 0, assets);
    assert.equal(res.pyRes.status, 0, assets);
    assert.ok(res.tsRes.stdout.includes(NOTE), res.tsRes.stdout);
    assert.ok(res.tsCache?.includes('"_board_issue_flow"') === true, res.tsCache);
    assert.equal(res.tsCache, res.pyCache, assets);
    assert.equal(
      res.tsRes.stdout.replaceAll(res.tsHome, "<HOME>"),
      res.pyRes.stdout.replaceAll(res.pyHome, "<HOME>"),
      assets,
    );
  }
});

// R1-F1: ledger phase retries refs that plan phase failed to persist on replace #1.
void test("f1: ledger phase saves unpersisted plan ref when first replace hits ENOSPC", () => {
  const ledger =
    '{"ts":"2026-03-19T10:00:00+00:00","event":"failure","repo":"acme/widgets","issue":"1"}\n';
  for (const assets of [PLAIN, PREFERENCE]) {
    const res = runPair(RUN, {
      assets,
      plans: ALPHA,
      ledger,
      gh: forge(openStates(CREATED), flowReply(CREATED)),
      prepare: present,
      fault: "replace-first",
    });
    assert.equal(res.tsRes.status, "handled", assets);
    assert.equal(res.tsRes.exitCode, 0, assets);
    assert.equal(res.pyRes.status, 0, assets);
    assert.ok(res.tsCache?.includes('"acme/widgets"') === true, res.tsCache);
    assert.ok(res.tsCache.includes('"_board_issue_flow"'), res.tsCache);
    assert.equal(res.tsCache, res.pyCache, assets);
    assert.equal(
      res.tsRes.stdout.replaceAll(res.tsHome, "<HOME>"),
      res.pyRes.stdout.replaceAll(res.pyHome, "<HOME>"),
      assets,
    );
  }
});

// R1-F2: multi-repo signatures lock and replace per repo, isolating first-repo ENOSPC.
void test("f2: multi-repo signatures save per repo when first replace hits ENOSPC", () => {
  const plans = { "a.md": plan("acme/one", []), "b.md": plan("acme/two", []) };
  const cache = '{"acme/one": {}, "acme/two": {}}';
  const ledger =
    '{"ts":"2026-03-19T10:00:00+00:00","event":"friction","repo":"acme/one","signature":"example:worker:retry"}\n';
  const sigOpen = ghStub(`if (q.includes("states:OPEN")) console.log(JSON.stringify({ data: {
    repository: { issues: { nodes: [{ number: 2, issueState: "OPEN", createdAt: "${CREATED}",
      body: "<!-- orch:friction-signature example:worker:retry -->" }],
      pageInfo: { hasNextPage: false, endCursor: null } } },
    search: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } }));
  else process.exit(1);`);
  for (const assets of [PLAIN, PREFERENCE]) {
    const out = assertParity(
      RUN,
      { assets, plans, cache, ledger, gh: sigOpen, prepare: present, fault: "replace-first" },
      assets,
    );
    assert.ok(out.includes("note: forge reconciliation incomplete for acme/one\n"), out);
    assert.ok(!out.includes("note: forge reconciliation incomplete for acme/two\n"), out);
    assert.ok(out.includes("quiet: acme/two#2\n"), out);
  }
});

// R1-F3: intermediate state after partial write failure never defers post-write.
void test("f3: nonboolean signature_unverified on intermediate closed state defers before write", () => {
  const cache = JSON.stringify({
    "acme/widgets": {
      "1": {
        state: "open",
        ts: "2026-03-01T00:00:00+00:00",
        signatures: [],
        signature_unverified: 1,
      },
    },
  });
  const closedPlanOpenSig =
    ghStub(`if (q.includes("issueOrPullRequest")) {${openStates(CREATED).replace("OPEN", "CLOSED")}}
  else if (q.includes("states:OPEN")) console.log(JSON.stringify({ data: {
    repository: { issues: { nodes: [{ number: 1, issueState: "OPEN", createdAt: "${CREATED}", body: "" }],
      pageInfo: { hasNextPage: false, endCursor: null } } } } }));
  else process.exit(1);`);
  for (const assets of [PLAIN, PREFERENCE]) {
    const res = runPair(FORGE, {
      assets,
      plans: ALPHA,
      cache,
      gh: closedPlanOpenSig,
      fault: "replace-second",
    });
    assert.equal(res.tsRes.status, "defer", assets);
    assert.equal(res.tsCache, cache, assets);
    assert.equal(res.tsLockExists, false, assets);
    assert.equal(res.pyRes.status, 0, assets);
    assert.ok(res.pyRes.stdout.includes(NOTE), res.pyRes.stdout);
  }
});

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
  assertParity(
    RUN,
    { assets: PREFERENCE, plans: ALPHA, cache: fresh, prepare: readOnlyWithLock },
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

const lag = forge(openStates(CREATED).replace("OPEN", "CLOSED"));
// #3609 Case 5: late lock, replace failure with saved repo, 0555 dir with existing 0600 lock.
void test("case 5: a cache that cannot be saved is reported natively as Python does", (t) => {
  const base = { plans: ALPHA, gh: noIssues };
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
        if (args === FORGE) for (const out of [late, full]) assert.ok(out.includes(NOTE), out);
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
  for (const assets of [PLAIN, PREFERENCE]) {
    const out = assertParity(
      FORGE,
      { ...base, assets, cache: KNOWN, prepare: readOnlyWithLock },
      "read-only",
    );
    assert.ok(out.includes(NOTE), out);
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

// Final-review F1: ENOSPC on phase-1 replace + failing 2nd state query -> flow only + note.
void test("f1: failed phase-1 replace re-queries ledger ref and reports incomplete on 2nd failure", () => {
  const ledger =
    '{"ts":"2026-03-19T10:00:00+00:00","event":"failure","repo":"acme/widgets","issue":"1"}\n';
  const openOnceThenFail = ghStub(`
const fs = require("node:fs");
const path = require("node:path");
const counter = path.join(path.dirname(process.argv[1]), "state-calls");
if (q.includes("issueOrPullRequest")) {
  const n = (fs.existsSync(counter) ? Number(fs.readFileSync(counter, "utf8")) : 0) + 1;
  fs.writeFileSync(counter, String(n));
  if (n > 1) process.exit(1);
  ${openStates(CREATED)}
} else if (q.includes("ISSUE_ADVANCED")) {${flowReply(CREATED)}}
else process.exit(1);`);
  for (const assets of [PLAIN, PREFERENCE]) {
    const res = runPair(RUN, {
      assets,
      plans: ALPHA,
      ledger,
      gh: openOnceThenFail,
      prepare: present,
      fault: "replace-first",
    });
    assert.equal(res.tsRes.status, "handled", assets);
    assert.equal(res.tsRes.exitCode, 0, assets);
    assert.equal(res.pyRes.status, 0, assets);
    assert.ok(
      res.tsRes.stdout.includes("note: forge reconciliation incomplete for acme/widgets#1\n"),
    );
    assert.ok(res.tsCache?.includes('"_board_issue_flow"') === true, res.tsCache);
    assert.ok(!res.tsCache.includes('"acme/widgets":{"1"'), res.tsCache);
    assert.equal(res.tsCache, res.pyCache, assets);
    assert.equal(
      res.tsRes.stdout.replaceAll(res.tsHome, "<HOME>"),
      res.pyRes.stdout.replaceAll(res.pyHome, "<HOME>"),
      assets,
    );
  }
});

// PR #3776 R1-F1: independent ledger ref (#2) is not re-queried after phase-1 ENOSPC.
void test("f1: failed phase-1 replace preserves independent ledger ref without re-query", () => {
  const ledger =
    '{"ts":"2026-03-19T10:00:00+00:00","event":"failure","repo":"acme/widgets","issue":"2"}\n';
  const openOncePerIssue = ghStub(`
const fs = require("node:fs");
const path = require("node:path");
const counter = path.join(path.dirname(process.argv[1]), "issue-calls.json");
if (q.includes("issueOrPullRequest")) {
  const seen = fs.existsSync(counter) ? JSON.parse(fs.readFileSync(counter, "utf8")) : {};
  const entries = {};
  for (const [, n] of q.matchAll(/r(\\d+):\\s*issueOrPullRequest/g)) {
    seen[n] = (seen[n] || 0) + 1;
    if (n === "2" && seen[n] > 1) process.exit(1);
    entries["r" + n] = { issueState: "OPEN", createdAt: "${CREATED}", body: "" };
  }
  fs.writeFileSync(counter, JSON.stringify(seen));
  console.log(JSON.stringify({ data: { repository: entries } }));
} else if (q.includes("ISSUE_ADVANCED")) {${flowReply(CREATED)}}
else process.exit(1);`);
  for (const assets of [PLAIN, PREFERENCE]) {
    const res = runPair(RUN, {
      assets,
      plans: ALPHA,
      ledger,
      gh: openOncePerIssue,
      prepare: present,
      fault: "replace-first",
    });
    assert.equal(res.tsRes.status, "handled", assets);
    assert.equal(res.tsRes.exitCode, 0, assets);
    assert.equal(res.pyRes.status, 0, assets);
    assert.ok(
      !res.tsRes.stdout.includes("note: forge reconciliation incomplete"),
      res.tsRes.stdout,
    );
    assert.ok(res.tsCache?.includes('"2"') === true, res.tsCache);
    assert.ok(!res.tsCache.includes('"1"'), res.tsCache);
    assert.equal(res.tsCache, res.pyCache, assets);
    assert.equal(
      res.tsRes.stdout.replaceAll(res.tsHome, "<HOME>"),
      res.pyRes.stdout.replaceAll(res.pyHome, "<HOME>"),
      assets,
    );
  }
});

// PR #3776 R1-F1 mixed: ledger has both #1 (phase-1 dependent) and #2 (independent).
void test("f1: failed phase-1 replace re-queries only dependent #1 and keeps independent #2", () => {
  const ledger =
    '{"ts":"2026-03-19T10:00:00+00:00","event":"failure","repo":"acme/widgets","issue":"1"}\n' +
    '{"ts":"2026-03-19T10:00:00+00:00","event":"failure","repo":"acme/widgets","issue":"2"}\n';
  const failSecond1AndAnyExtra2 = ghStub(`
const fs = require("node:fs");
const path = require("node:path");
const counter = path.join(path.dirname(process.argv[1]), "issue-calls.json");
if (q.includes("issueOrPullRequest")) {
  const seen = fs.existsSync(counter) ? JSON.parse(fs.readFileSync(counter, "utf8")) : {};
  const entries = {};
  for (const [, n] of q.matchAll(/r(\\d+):\\s*issueOrPullRequest/g)) {
    seen[n] = (seen[n] || 0) + 1;
    if (n === "2" && seen[n] > 1) process.exit(1);
    if (n === "1" && seen[n] > 1) continue;
    entries["r" + n] = { issueState: "OPEN", createdAt: "${CREATED}", body: "" };
  }
  fs.writeFileSync(counter, JSON.stringify(seen));
  console.log(JSON.stringify({ data: { repository: entries } }));
} else if (q.includes("ISSUE_ADVANCED")) {${flowReply(CREATED)}}
else process.exit(1);`);
  for (const assets of [PLAIN, PREFERENCE]) {
    const res = runPair(RUN, {
      assets,
      plans: ALPHA,
      ledger,
      gh: failSecond1AndAnyExtra2,
      prepare: present,
      fault: "replace-first",
    });
    assert.equal(res.tsRes.status, "handled", assets);
    assert.equal(res.tsRes.exitCode, 0, assets);
    assert.equal(res.pyRes.status, 0, assets);
    assert.ok(
      res.tsRes.stdout.includes("note: forge reconciliation incomplete for acme/widgets#1\n"),
      res.tsRes.stdout,
    );
    assert.ok(!res.tsRes.stdout.includes("acme/widgets#2"), res.tsRes.stdout);
    assert.ok(res.tsCache?.includes('"2"') === true, res.tsCache);
    assert.ok(!res.tsCache.includes('"1"'), res.tsCache);
    assert.equal(res.tsCache, res.pyCache, assets);
    assert.equal(
      res.tsRes.stdout.replaceAll(res.tsHome, "<HOME>"),
      res.pyRes.stdout.replaceAll(res.pyHome, "<HOME>"),
      assets,
    );
  }
});
