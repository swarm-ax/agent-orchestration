import assert from "node:assert/strict";
import { chmodSync } from "node:fs";
import test from "node:test";

import {
  ALPHA,
  assertParity,
  flowReply,
  forge,
  ghStub,
  NOW,
  openStates,
  plan,
  PREFERENCE,
  runPair,
} from "../../../tooling/parity/board-reconcile-fixture.ts";
import { guard } from "../../../tooling/parity/fixtures/board-reconcile-faults.ts";

const PLAIN = "version: 1\n";
const CREATED = "2026-03-01T00:00:00Z";
const RUN = ["--reconcile", "--now", NOW];
const FORGE = ["--reconcile", "--forge-repo", "acme/widgets", "--now", NOW];
const MODES = [
  ["PLAIN", PLAIN],
  ["PREFERENCE", PREFERENCE],
] as const;
const NOTE = "note: forge reconciliation incomplete for acme/widgets\n";
const KNOWN = '{"acme/widgets": {}}';
const EMPTY_PLAN = { "a.md": plan("acme/widgets", []) };
const rootRun = process.getuid?.() === 0;

const present = (home: string): void => guard(home).close();
const readOnlyWithLock = (home: string): void => {
  present(home);
  chmodSync(home, 0o555);
};
const noIssues = ghStub(`if (q.includes("states:OPEN")) console.log(JSON.stringify({ data: {
  repository: { issues: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } } }));
else process.exit(1);`);
const stateAndNoIssues = ghStub(`if (q.includes("issueOrPullRequest")) {${openStates(CREATED)}}
else if (q.includes("states:OPEN")) console.log(JSON.stringify({ data: {
  repository: { issues: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } } }));
else process.exit(1);`);
const checkExact = (
  res: ReturnType<typeof runPair>,
  label: string,
  expectedBytes?: number,
  expectedKeys?: { repo: string; keys: string[] },
): string => {
  assert.equal(res.tsRes.status, "handled", label);
  assert.equal(res.tsRes.exitCode, 0, label);
  assert.equal(res.pyRes.status, 0, label);
  assert.equal(
    res.tsRes.stdout.replaceAll(res.tsHome, "<HOME>"),
    res.pyRes.stdout.replaceAll(res.pyHome, "<HOME>"),
    label,
  );
  assert.equal(res.tsRes.stderr, res.pyRes.stderr, label);
  assert.equal(res.tsCache, res.pyCache, label);
  if (expectedBytes !== undefined) {
    assert.equal(Buffer.byteLength(res.tsCache ?? "", "utf8"), expectedBytes, label);
    assert.equal(Buffer.byteLength(res.pyCache ?? "", "utf8"), expectedBytes, label);
  }
  if (expectedKeys !== undefined) {
    const parsed = JSON.parse(res.tsCache ?? "{}") as Record<string, Record<string, unknown>>;
    assert.deepEqual(Object.keys(parsed[expectedKeys.repo] ?? {}), expectedKeys.keys, label);
  }
  return res.tsRes.stdout;
};

// Case 1 (#3609-1): no cache, 0555 dir with valid 0600 lock, 1 pending ref, 0 sig issues, flow fails.
void test("case 1: no cache, 0555 dir with 0600 lock raises no signature note", (t) => {
  if (rootRun) return t.skip("root writes to every directory");
  for (const [name, assets] of MODES) {
    const res = runPair(FORGE, {
      assets,
      plans: ALPHA,
      gh: stateAndNoIssues,
      prepare: readOnlyWithLock,
    });
    const out = checkExact(res, `case 1 ${name}`);
    assert.equal(res.tsCache, undefined, name);
    assert.ok(!out.includes(NOTE), out);
  }
});

// Case 2 (#3609-2): writable dir, every replace hits ENOSPC, flow fails.
void test("case 2: ENOSPC on every replace raises no signature note", () => {
  for (const [name, assets] of MODES) {
    const res = runPair(FORGE, {
      assets,
      plans: ALPHA,
      gh: stateAndNoIssues,
      prepare: present,
      fault: "replace",
    });
    const out = checkExact(res, `case 2 ${name}`);
    assert.equal(res.tsCache, undefined, name);
    assert.ok(!out.includes(NOTE), out);
  }
});

// Case 3 (#3609-3): signature replace OK, flow replace fails.
void test("case 3: signature replace OK and flow replace ENOSPC saves signatures without note", () => {
  for (const [name, assets] of MODES) {
    const res = runPair(FORGE, {
      assets,
      plans: EMPTY_PLAN,
      cache: KNOWN,
      gh: noIssues,
      prepare: present,
      fault: "replace-large",
    });
    const out = checkExact(res, `case 3 ${name}`);
    assert.equal(res.tsCache, `${KNOWN}\n`, name);
    assert.ok(!out.includes(NOTE), out);
  }
});

// Case 4 (#3609-4): signature replace fails, flow replace OK.
void test("case 4: signature replace ENOSPC and flow replace OK emits note and saves flow", () => {
  for (const [name, assets] of MODES) {
    const res = runPair(FORGE, {
      assets,
      plans: EMPTY_PLAN,
      cache: KNOWN,
      gh: noIssues,
      prepare: present,
      fault: "replace-first",
    });
    const out = checkExact(res, `case 4 ${name}`);
    assert.ok(out.includes(NOTE), out);
    assert.ok(res.tsCache?.includes('"_board_issue_flow"') === true, res.tsCache);
  }
});

// Case 5 (#3609-5): late lock / replace fail with prior repo / 0555 dir with 0600 lock.
void test("case 5: lock/replace/read-only failure with prior repo emits note natively", (t) => {
  const base = { plans: ALPHA, gh: noIssues };
  for (const [name, assets] of MODES) {
    const late = runPair(FORGE, { ...base, assets, fault: "late" });
    const lateOut = checkExact(late, `case 5 late ${name}`);
    assert.ok(lateOut.includes(NOTE), lateOut);
    const full = runPair(FORGE, { ...base, assets, cache: KNOWN, fault: "replace" });
    const fullOut = checkExact(full, `case 5 replace ${name}`);
    assert.ok(fullOut.includes(NOTE), fullOut);
  }
  if (rootRun) return t.skip("root writes to every directory");
  for (const [name, assets] of MODES) {
    const ro = runPair(FORGE, { ...base, assets, cache: KNOWN, prepare: readOnlyWithLock });
    const roOut = checkExact(ro, `case 5 read-only ${name}`);
    assert.ok(roOut.includes(NOTE), roOut);
  }
});

// Case 6 (#3746 R1-F1): same ref #1, ENOSPC only on replace #1, 2nd #1 query OK -> key order 1.
void test("case 6: phase-1 ENOSPC with successful phase-2 re-query of #1 matches Python", () => {
  const ledger =
    '{"ts":"2026-03-19T10:00:00+00:00","event":"failure","repo":"acme/widgets","issue":"1"}\n';
  for (const [name, assets] of MODES) {
    const res = runPair(RUN, {
      assets,
      plans: ALPHA,
      ledger,
      gh: forge(openStates(CREATED), flowReply(CREATED)),
      prepare: present,
      fault: "replace-first",
    });
    // Both Python and TS write 304 B with this flow payload (open: 1); key order is ["1"].
    const out = checkExact(res, `case 6 ${name}`, 304, { repo: "acme/widgets", keys: ["1"] });
    assert.ok(!out.includes("note: forge reconciliation incomplete"), out);
  }
});

// Case 7 (#3746 Final-F1): same ref #1, ENOSPC #1, 2nd #1 query fails, flow OK -> 166 B + note.
void test("case 7: phase-1 ENOSPC with failed phase-2 re-query of #1 saves flow only (166 B)", () => {
  const ledger =
    '{"ts":"2026-03-19T10:00:00+00:00","event":"failure","repo":"acme/widgets","issue":"1"}\n';
  const openOnceThenFail = ghStub(`
const fs = require("node:fs");
const path = require("node:path");
const counter = path.join(path.dirname(process.argv[1]), "calls.json");
if (q.includes("issueOrPullRequest")) {
  const seen = fs.existsSync(counter) ? JSON.parse(fs.readFileSync(counter, "utf8")).n : 0;
  fs.writeFileSync(counter, JSON.stringify({ n: seen + 1 }));
  if (seen >= 1) process.exit(1);
  ${openStates(CREATED)}
} else if (q.includes("ISSUE_ADVANCED")) {${flowReply(CREATED)}}
else process.exit(1);`);
  for (const [name, assets] of MODES) {
    const res = runPair(RUN, {
      assets,
      plans: ALPHA,
      ledger,
      gh: openOnceThenFail,
      prepare: present,
      fault: "replace-first",
    });
    const out = checkExact(res, `case 7 ${name}`, 166);
    assert.ok(out.includes("note: forge reconciliation incomplete for acme/widgets#1\n"), out);
    assert.ok(res.tsCache?.includes('"acme/widgets":{"1"') !== true, res.tsCache);
  }
});

// Case 8 (#3746 R1-F2): two repos (acme/one, acme/two), signatures, ENOSPC on replace #1.
void test("case 8: multi-repo signatures isolate first-repo ENOSPC and keep acme/two#2 quiet", () => {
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
  for (const [name, assets] of MODES) {
    const res = runPair(RUN, {
      assets,
      plans,
      cache,
      ledger,
      gh: sigOpen,
      prepare: present,
      fault: "replace-first",
    });
    const out = checkExact(res, `case 8 ${name}`, undefined, { repo: "acme/two", keys: ["2"] });
    assert.ok(out.includes("note: forge reconciliation incomplete for acme/one\n"));
    assert.ok(!out.includes("note: forge reconciliation incomplete for acme/two\n"));
    assert.ok(out.includes("quiet: acme/two#2\n"));
  }
});

// Case 9 (#3746 R1-F3): stale cache with signature_unverified: 1, plan CLOSED, sig open #1, replace #2 fails.
void test("case 9: signature_unverified: 1 with ENOSPC on replace #2 matches Python with 0 defer", () => {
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
  for (const [name, assets] of MODES) {
    const res = runPair(FORGE, {
      assets,
      plans: ALPHA,
      cache,
      gh: closedPlanOpenSig,
      prepare: present,
      fault: "replace-second",
    });
    const out = checkExact(res, `case 9 ${name}`, undefined, { repo: "acme/widgets", keys: ["1"] });
    assert.ok(out.includes(NOTE), out);
  }
});

// Case 10 (#3746 R2/Final-F3): concurrent writer inserts unmodelable shapes before lock #1.
void test("case 10: concurrent writer variants before lock #1 match Python with 0 defer", () => {
  const variants: [string, string, number | undefined][] = [
    [
      "signature_unverified: 1",
      '{"acme/other":{"99":{"state":"closed","ts":"2026-03-20T12:00:00+00:00","signatures":[],"signature_unverified":1}}}',
      382,
    ],
    [
      "unsupported ISO",
      '{"acme/other":{"99":{"state":"closed","ts":"2026-W52-6T12:00:00Z","signatures":[]}}}',
      undefined,
    ],
    [
      "duplicate normalized key",
      '{"acme/other":{"99":{"state":"closed","ts":"2026-03-20T12:00:00+00:00"}},"ACME/OTHER":{"99":{"state":"closed","ts":"2026-03-20T12:00:00+00:00"}}}',
      undefined,
    ],
    ["corrupt JSON", "{not json", undefined],
    ["non-object root", "[]", undefined],
  ];
  for (const [label, inserted, bytes] of variants) {
    const states = `
      const fs = require("node:fs");
      const path = require("node:path");
      fs.writeFileSync(path.join(process.env.HOME, ".forge-states.json"), ${JSON.stringify(inserted)});
      ${openStates(CREATED)}
    `;
    const gh = forge(states);
    for (const [name, assets] of MODES) {
      const res = runPair(RUN, { assets, plans: ALPHA, gh });
      const out = checkExact(res, `case 10 ${label} ${name}`, bytes);
      assert.ok(out.includes("quiet: acme/widgets#1"), `${label} ${name}`);
    }
  }
});

// Case 11 (#3776 R1-F1): plan #1 + independent ledger #2, ENOSPC #1, extra #2 query fails, flow OK -> 304 B.
void test("case 11: independent ledger ref #2 is queried once and saved (304 B)", () => {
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
  for (const [name, assets] of MODES) {
    const res = runPair(RUN, {
      assets,
      plans: ALPHA,
      ledger,
      gh: openOncePerIssue,
      prepare: present,
      fault: "replace-first",
    });
    const out = checkExact(res, `case 11 ${name}`, 304, { repo: "acme/widgets", keys: ["2"] });
    assert.ok(!out.includes("note: forge reconciliation incomplete"), out);
  }
});

// Case 12 (#3776 R1-F1 mixed): ledger #1 + #2, #1 fails 2nd query, #2 not re-queried -> 304 B, note #1 only.
void test("case 12: mixed ledger #1 (2nd fail) + #2 (once) saves #2 + flow (304 B) with note #1 only", () => {
  const ledger =
    '{"ts":"2026-03-19T10:00:00+00:00","event":"failure","repo":"acme/widgets","issue":"1"}\n' +
    '{"ts":"2026-03-19T10:00:00+00:00","event":"failure","repo":"acme/widgets","issue":"2"}\n';
  const failSecond1AndExtra2 = ghStub(`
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
  for (const [name, assets] of MODES) {
    const res = runPair(RUN, {
      assets,
      plans: ALPHA,
      ledger,
      gh: failSecond1AndExtra2,
      prepare: present,
      fault: "replace-first",
    });
    const out = checkExact(res, `case 12 ${name}`, 304, { repo: "acme/widgets", keys: ["2"] });
    assert.ok(out.includes("note: forge reconciliation incomplete for acme/widgets#1\n"), out);
    assert.ok(!out.includes("acme/widgets#2"), out);
  }
});

// Case 13 (#3776 R2-F1): ledger issue "1" + "other/team#2", ENOSPC #1, 2nd #1 fails -> 302 B, only #2 + flow.
void test("case 13: ledger #1 + other/team#2 never re-injects failed #1 (302 B)", () => {
  const ledger =
    '{"ts":"2026-03-19T10:00:00+00:00","event":"failure","repo":"acme/widgets","issue":"1"}\n' +
    '{"ts":"2026-03-19T10:00:00+00:00","event":"failure","repo":"acme/widgets","issue":"other/team#2"}\n';
  const failSecond1 = ghStub(`
const fs = require("node:fs");
const path = require("node:path");
const counter = path.join(path.dirname(process.argv[1]), "issue-calls.json");
if (q.includes("issueOrPullRequest")) {
  const seen = fs.existsSync(counter) ? JSON.parse(fs.readFileSync(counter, "utf8")) : {};
  const entries = {};
  for (const [, n] of q.matchAll(/r(\\d+):\\s*issueOrPullRequest/g)) {
    seen[n] = (seen[n] || 0) + 1;
    if (n === "1" && seen[n] > 1) continue;
    entries["r" + n] = { issueState: "OPEN", createdAt: "${CREATED}", body: "" };
  }
  fs.writeFileSync(counter, JSON.stringify(seen));
  console.log(JSON.stringify({ data: { repository: entries } }));
} else if (q.includes("ISSUE_ADVANCED")) {${flowReply(CREATED)}}
else process.exit(1);`);
  for (const [name, assets] of MODES) {
    const res = runPair(RUN, {
      assets,
      plans: ALPHA,
      ledger,
      gh: failSecond1,
      prepare: present,
      fault: "replace-first",
    });
    const out = checkExact(res, `case 13 ${name}`, 302, { repo: "other/team", keys: ["2"] });
    assert.ok(res.tsCache?.includes('"acme/widgets"') !== true, res.tsCache);
    assert.ok(out.includes("note: forge reconciliation incomplete for acme/widgets#1\n"), out);
  }
});

// Case 14 (#3776 R2-F2): ledger issue "1" + issue "2" same repo, ENOSPC #1, all queries OK -> 424 B, keys [1, 2].
void test("case 14: ledger #1 + #2 same repo preserves exact key order 1, 2 (424 B)", () => {
  const ledger =
    '{"ts":"2026-03-19T10:00:00+00:00","event":"failure","repo":"acme/widgets","issue":"1"}\n' +
    '{"ts":"2026-03-19T10:00:00+00:00","event":"failure","repo":"acme/widgets","issue":"2"}\n';
  const allOpen = ghStub(`
if (q.includes("issueOrPullRequest")) {
  const entries = {};
  for (const [, n] of q.matchAll(/r(\\d+):\\s*issueOrPullRequest/g)) {
    entries["r" + n] = { issueState: "OPEN", createdAt: "${CREATED}", body: "" };
  }
  console.log(JSON.stringify({ data: { repository: entries } }));
} else if (q.includes("ISSUE_ADVANCED")) {${flowReply(CREATED)}}
else process.exit(1);`);
  for (const [name, assets] of MODES) {
    const res = runPair(RUN, {
      assets,
      plans: ALPHA,
      ledger,
      gh: allOpen,
      prepare: present,
      fault: "replace-first",
    });
    checkExact(res, `case 14 ${name}`, 424, { repo: "acme/widgets", keys: ["1", "2"] });
  }
});

// F4 (#3804 r1): newer closed entry arriving during ISSUE_ADVANCED does not suppress quiet in PLAIN or PREFERENCE.
void test("F4: closed entry written during ISSUE_ADVANCED keeps quiet and 240 B in PLAIN and PREFERENCE", () => {
  const inserted = '{"acme/widgets":{"1":{"state":"closed","ts":"2026-03-20T12:01:00Z"}}}';
  const gh = ghStub(`
    const fs = require("node:fs");
    const path = require("node:path");
    const cachePath = path.join(process.env.HOME, ".forge-states.json");
    if (q.includes("issueOrPullRequest")) {
      console.log(JSON.stringify({ data: { repository: {
        r1: { issueState: "OPEN", createdAt: "${CREATED}", body: "" },
      }}}));
    } else if (q.includes("ISSUE_ADVANCED")) {
      fs.writeFileSync(cachePath, ${JSON.stringify(inserted)});
      ${flowReply(CREATED)}
    } else process.exit(1);
  `);
  for (const [name, assets] of MODES) {
    const args = name === "PLAIN" ? RUN : ["--now", NOW];
    const res = runPair(args, { assets, plans: ALPHA, gh });
    const out = checkExact(res, `F4 ${name}`, 240, { repo: "acme/widgets", keys: ["1"] });
    assert.ok(out.includes("quiet: acme/widgets#1"), `F4 ${name}`);
  }
  assertParity(RUN, { assets: PLAIN, plans: ALPHA, gh }, "F4 PLAIN full parity");
});
