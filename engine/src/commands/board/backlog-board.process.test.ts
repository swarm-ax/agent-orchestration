import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";

import { backlogLine, missingNotes, targetConfig } from "./backlog-board.ts";
import {
  closedReference,
  filingProposal,
  gateKind,
  oldestInWindow,
  signal,
  validSignature,
} from "./friction-signal.ts";

const script = String.raw`
import json, sys
from datetime import datetime, timezone
from types import SimpleNamespace
sys.path.insert(0, 'skills/agent-orchestration/scripts')
import orch_friction_signal as f
import orch_backlog_board as b
import orch_ledger_fields as fields
class Core:
    _FULL = False
    _shown = staticmethod(fields._shown)
    _ts = staticmethod(fields._ts)
    _preference = staticmethod(lambda assets, key: assets)
    _orch_command = staticmethod(lambda a, *args, **kwargs: 'command' + (':' + args[-1] if '--forge-repo' in args else ''))
c = Core()
now = datetime.fromisoformat('2026-03-04T00:00:00+00:00')
rows = [
 {'event':'friction','signature':'a:b:c','ts':'2026-03-01T00:00:00Z'},
 {'event':'friction','signature':'a:b:c','ts':'2026-02-28T23:59:59Z'},
 {'event':'friction','signature':'a:b:c','ts':'2026-03-05T00:00:00Z'},
 {'event':'friction','signature':'bad','ts':'2026-03-02T00:00:00Z'},
 {'event':'friction','signature':'a:b:c','issue':'#4','ts':'2026-03-02T00:00:00Z'},
 {'event':'friction','signature':'a:b:c','ts':'broken'},
]
missing = {('repo',2): 'acme/repo', ('repo',1): None, ('else',3): 'acme/else'}
backlog = SimpleNamespace(missing=missing, target='repo', policy_repo=None, policy_forge=None, forge_target=None, priority_config={'enabled':False}, global_priority_config={'enabled':False})
ranked = [SimpleNamespace(ref=('else',3))]
print(json.dumps({
 'tokens': [f._token(part) for part in json.loads(sys.stdin.read())],
 'oldest': [f.oldest_in_window(c, days, now, list(enumerate(rows)), 3) for days in [3, 1, 0]],
 'empty': f.oldest_in_window(c, 3, now, [], 3),
 'valid': [f.valid_signature(s) for s in ['a:b:c','a:b:C','a::c','a:b:c\n',None]],
 'gates': [f.gate_kind(*x) for x in [('review-round','redesign'),('review-round','dirty-range'),('land-check-extra','checks-pending'),('land-check','other')]],
 'filing': [f.filing_proposal(c, ('a:b:c', ref), width) for ref in ['', 'https://github.com/x/y/issues/1'] for width in [0, 42, 500]],
 'missing': list(b.missing_notes(c, None, backlog, ranked)),
 'priority_missing': list(b.missing_notes(c, None, SimpleNamespace(**{**backlog.__dict__, 'global_priority_config':{'enabled':True}}), ranked)),
}, ensure_ascii=False))
`;

void test("friction and missing observation output matches Python", () => {
  const parts = ["café", "Straße", "İıſK", "ﬃ", "ẞ", "東京", "a".repeat(159) + "ß"];
  const python = spawnSync("python3", ["-c", script], {
    input: JSON.stringify(parts),
    cwd: new URL("../../../../", import.meta.url),
    encoding: "utf8",
  });
  assert.equal(python.status, 0, python.stderr);
  const expected = JSON.parse(python.stdout) as Record<string, unknown>;
  assert.deepEqual(
    signal("source", parts, "stamp", { component: "skill" })["signature"]?.split(":"),
    expected["tokens"],
  );
  const rows = [
    { event: "friction", signature: "a:b:c", ts: "2026-03-01T00:00:00Z" },
    { event: "friction", signature: "a:b:c", ts: "2026-02-28T23:59:59Z" },
    { event: "friction", signature: "a:b:c", ts: "2026-03-05T00:00:00Z" },
    { event: "friction", signature: "bad", ts: "2026-03-02T00:00:00Z" },
    { event: "friction", signature: "a:b:c", issue: "#4", ts: "2026-03-02T00:00:00Z" },
    { event: "friction", signature: "a:b:c", ts: "broken" },
  ] as const;
  const now = Date.parse("2026-03-04T00:00:00Z") * 1000;
  const entries = rows.map((row, i) => [i, row] as const);
  assert.deepEqual(
    [3, 1, 0].map((days) => oldestInWindow(now, entries, days, 3)),
    expected.oldest,
  );
  assert.equal(oldestInWindow(now, [], 3, 3), expected.empty);
  assert.deepEqual(["a:b:c", "a:b:C", "a::c", "a:b:c\n", null].map(validSignature), expected.valid);
  assert.deepEqual(
    [
      ["review-round", "redesign"],
      ["review-round", "dirty-range"],
      ["land-check-extra", "checks-pending"],
      ["land-check", "other"],
    ].map(([gate, reason]) => gateKind(gate ?? "", reason ?? "") ?? null),
    expected.gates,
  );
  assert.deepEqual(
    ["", "https://github.com/x/y/issues/1"].flatMap((ref) =>
      [0, 42, 500].map((width) => filingProposal("a:b:c", ref, width, false)),
    ),
    expected.filing,
  );
  const missing = [
    [["repo", 2], "acme/repo"],
    [["repo", 1], null],
    [["else", 3], "acme/else"],
  ] as const;
  const command = (repo?: string) =>
    "command" + (repo !== undefined && repo !== "" ? ":" + repo : "");
  assert.deepEqual(
    missingNotes(missing, [["else", 3]], "repo", false, false, command),
    expected.missing,
  );
  assert.deepEqual(
    missingNotes(missing, [["else", 3]], "repo", true, false, command),
    expected.priority_missing,
  );
});

void test("closed references and empty backlog lines", () => {
  assert.equal(closedReference([10, ["x/y", 4]], 10), null);
  assert.equal(closedReference([10, ["x/y", 4]], 11), "https://github.com/x/y/issues/4");
  assert.equal(closedReference(undefined, 0), "");
  assert.equal(
    backlogLine(
      {
        ref: ["x", 4],
        qualified: "",
        staleState: "",
        issueReach: "",
        signatures: new Set(),
        occurrences: 0,
        lastSeen: null,
        windowCount: 0,
        recurrence: 0,
        reasons: [],
      },
      false,
    ),
    "#4: no ranking signals",
  );
});

void test("cached signature ties and distinct occurrences match Python", async () => {
  const { BacklogIdentity } = await import("../../backlog/identity.ts");
  const { distinctOccurrences, indexCachedSignatures } = await import("./friction-signal.ts");
  const oracle = String.raw`
import sys, json
from datetime import datetime
from types import SimpleNamespace
sys.path.insert(0, 'skills/agent-orchestration/scripts')
import orch_friction_signal as f, orch_ledger_fields as fields
core = SimpleNamespace(_ts=fields._ts, _ledger_ref_key=fields._ledger_ref_key)
b = SimpleNamespace(core=core, now=datetime.fromisoformat('2026-03-04T00:00:00+00:00'), signatures={}, closed_signatures={})
for repo,n in [('a/repo',1),('z/repo',2),('b/repo',3)]:
 f.index_cached_signatures(b, {'state':'closed','closed_at':'2026-03-03T00:00:00+00:00','signatures':['a:b:c','bad']}, (repo,n))
rows = [(1, {'event':'friction','signature':'a:b:c','repo':'x/repo','ref':'#1','source':'x'}, datetime.fromisoformat('2026-03-03T00:00:00+00:00')),
 (2, {'event':'friction','signature':'a:b:c','repo':'x/repo','ref':'#1','source':'x'}, datetime.fromisoformat('2026-03-03T00:00:00+00:00')),
 (3, {'event':'friction','signature':'a:b:c','repo':'x/repo','ref':'#1','source':'x'}, datetime.fromisoformat('2026-03-03T02:00:00+00:00')),
 (4, {'event':'friction','signature':'hold:land-check:checks-pending','repo':'x/repo','ref':'#1','source':'x'}, datetime.fromisoformat('2026-03-03T02:00:00+00:00'))]
print(json.dumps({'closed':b.closed_signatures['a:b:c'][1], 'lines':[row[0] for row in f.distinct_occurrences(core, rows, lambda x: x, 2)]}))
`;
  const python = spawnSync("python3", ["-c", oracle], {
    cwd: new URL("../../../../", import.meta.url),
    encoding: "utf8",
  });
  assert.equal(python.status, 0, python.stderr);
  const expected = JSON.parse(python.stdout) as { closed: [string, number]; lines: number[] };
  const active: Parameters<typeof indexCachedSignatures>[3] = new Map();
  const closed: Parameters<typeof indexCachedSignatures>[4] = new Map();
  const now = Date.parse("2026-03-04T00:00:00Z") * 1000;
  for (const identity of [
    ["a/repo", 1],
    ["z/repo", 2],
    ["b/repo", 3],
  ] as const)
    indexCachedSignatures(
      { state: "closed", closed_at: "2026-03-03T00:00:00+00:00", signatures: ["a:b:c", "bad"] },
      identity,
      now,
      active,
      closed,
    );
  assert.deepEqual(closed.get("a:b:c")?.[1], expected.closed);
  const stamp = Date.parse("2026-03-03T00:00:00Z") * 1000;
  const row = { event: "friction", signature: "a:b:c", repo: "x/repo", ref: "#1", source: "x" };
  const rows = [
    [1, row, stamp],
    [2, row, stamp],
    [3, row, stamp + 2 * 3600 * 1e6],
    [4, { ...row, signature: "hold:land-check:checks-pending" }, stamp + 2 * 3600 * 1e6],
  ] as const;
  assert.deepEqual(
    distinctOccurrences(rows, new BacklogIdentity("x/repo", new Map(), []), 2).map(
      ([line]) => line,
    ),
    expected.lines,
  );
});

void test("signal normalizes tokens and preserves optional fields", () => {
  assert.deepEqual(
    signal("source", [" --Hello / ", "...", "a B"], "2026-03-04T00:00:00Z", {
      component: "skill",
      runId: "run-1",
      ref: "",
    }),
    {
      event: "friction",
      signature: "hello:unknown:a-b",
      source: "source",
      ts: "2026-03-04T00:00:00Z",
      repo: "unknown",
      ref: "source",
      category: "unknown",
      severity: "P3",
      component: "skill",
      note: "hello:unknown:a-b",
      run_id: "run-1",
    },
  );
  const row = signal("source", ["a", "b", "c"], "stamp", {
    component: "skill",
    repo: "x/y",
    ref: "#123",
    runId: "",
  });
  assert.equal(row.ref, "#123");
  assert.equal(row.repo, "x/y");
  assert.equal(Object.hasOwn(row, "run_id"), false);
  assert.equal(
    signal("source", ["Straße", "ſK", "東京"], "stamp", { component: "skill" })["signature"],
    "strasse:sk:unknown",
  );
});

void test("target configuration respects repository and forge scope", () => {
  const local = {
    enabled: true,
    defaultReach: "repo",
    skillReach: 2,
    thresholds: { P0: 20, P1: 10, P2: 5 },
  };
  const global = { ...local, enabled: false };
  assert.equal(targetConfig("repo", null, "repo", "a/repo", local, global), local);
  assert.equal(targetConfig("repo", "a/repo", "repo", "a/repo", local, global), local);
  assert.equal(targetConfig("repo", "b/repo", "repo", "a/repo", local, global), global);
  assert.equal(targetConfig("other", null, "repo", "a/repo", local, global), global);
  assert.equal(targetConfig("", null, "", null, local, global), global);
});

void test("backlog line includes state, reach, decay, and reasons", () => {
  const item = {
    ref: ["repo", 7] as const,
    qualified: "a/repo",
    staleState: "open",
    issueReach: "skill",
    signatures: new Set(["a:b:c"]),
    occurrences: 2,
    lastSeen: "2026-03-04T00:00:00+00:00",
    windowCount: 2,
    recurrence: 1.25,
    reasons: ["blocks 1 item(s)/PR(s)", "P1"],
  };
  assert.equal(
    backlogLine(item, true),
    "#7: unverified, quiet, skill reach, 2 occurrence(s), decay 1.25, last seen 2026-03-04T00:00:00+00:00 | https://github.com/a/repo/issues/7",
  );
  assert.equal(
    backlogLine({ ...item, signatures: new Set<string>() }, false),
    "#7: unverified, skill reach, blocks 1 item(s)/PR(s), P1",
  );
});

void test("full filing proposals keep the complete signature", () => {
  const marker = " with <!-- orch:friction-signature a:b:c -->";
  assert.equal(filingProposal("a:b:c", "", 0, true), "file an issue for a:b:c" + marker);
  assert.equal(
    filingProposal("a:b:c", "https://github.com/a/b/issues/3", 0, true),
    "reopen https://github.com/a/b/issues/3 or file a follow-up for a:b:c" + marker,
  );
});

void test("missing notes handle empty repository names and plan scope", () => {
  const command = (repo?: string) => (repo === undefined ? "command" : `command:${repo}`);
  const rows = [
    [["repo", 1], ""],
    [["repo", 2], "a/repo"],
    [["other", 3], "b/other"],
  ] as const;
  assert.deepEqual(missingNotes(rows, [], "repo", false, false, command), [
    "missing forge observation for a/repo#2; run command:a/repo",
    "missing forge observation for #1; run orch.py board --reconcile --forge-repo <owner/repo> for the repository",
  ]);
  assert.deepEqual(missingNotes(rows, [["repo", 1]], "repo", true, true, command), [
    "identify the repository for #1; add qualified refs to a plan and run orch.py board --reconcile",
  ]);
  assert.deepEqual(missingNotes(rows, [], "repo", true, true, command), []);
  assert.throws(() => missingNotes([[[null, 1], "a/repo"]], [], null, false, false, command), {
    message: "missing reference ordering needs Python",
  });
});

void test("window fallback includes the exact microsecond boundary", () => {
  const now = Date.parse("2026-03-04T00:00:00Z") * 1000;
  const row = (ts: string) =>
    [[1, { event: "friction", signature: "a:b:c", ts }] as const] as const;
  for (const preference of [null, true, 0, -1, Infinity, "1"]) {
    assert.equal(
      oldestInWindow(now, row("2026-03-03T00:00:00.000000Z"), preference, 1),
      "2026-03-03",
    );
    assert.equal(oldestInWindow(now, row("2026-03-02T23:59:59.999999Z"), preference, 1), null);
  }
});
