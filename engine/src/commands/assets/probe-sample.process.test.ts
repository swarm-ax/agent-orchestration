import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import test from "node:test";

import {
  keepErrorExhaustion,
  keepUnprobedPolicies,
  matchSampleGroups,
  mergeAccountSample,
  mergeGroupSample,
  noticePolicyChange,
  preserveProviderLock,
  probeWindowStatuses,
  quotaSamples,
  scopeRecoveredInProbe,
  summarizeGroups,
  type ProbeEmit,
  type ProbeGroup,
  type ProbeNow,
} from "./entry-probe-sample.ts";

const SCRIPTS_DIR = resolve(import.meta.dirname, "../../../../skills/agent-orchestration/scripts");
const NOW_ISO = "2026-12-25T10:00:00+00:00";
const NOW: ProbeNow = { ms: Date.parse("2026-12-25T10:00:00Z"), offsetMinutes: 0 };

const PY_DRIVER = String.raw`
import copy, json, sys
from functools import partial
sys.path.insert(0, sys.argv[1])
import orch, orch_probe

payload = json.load(sys.stdin)
op = payload["op"]
now = orch.get_now(payload["now"])

if op == "window_statuses":
    s, ws = orch_probe._probe_window_statuses(
        orch, copy.deepcopy(payload["sample"]), payload["low"], payload["exhausted"], payload["manualReset"]
    )
    out = {"summary": s, "windows": ws}
elif op == "summarize_groups":
    out = orch_probe._summarize_groups(orch, copy.deepcopy(payload["groups"]), now)
elif op == "scope_recovered":
    out = orch_probe._scope_recovered_in_probe(
        orch, payload["prev"], payload["status"], payload["pct"], payload["window"], payload["resetsAt"], now
    )
elif op == "keep_error":
    out = orch_probe._keep_error_exhaustion(
        orch, payload["prev"], payload["status"], payload["pct"], payload["window"], payload["resetsAt"], now
    )
elif op == "quota_samples":
    out = list(orch_probe._quota_samples(orch, payload["provider"], payload["result"]))
elif op == "keep_unprobed":
    emits = []
    def notice(name, old, new, sources):
        orch_probe._notice_policy_change(
            orch, "/tmp/assets.yaml", "ag",
            lambda text, compact=True, short=None, *, policy_change=False: emits.append({"text": text, "compact": compact, "short": short, "policyChange": policy_change}),
            name, old, new, sources,
        )
    persisted = copy.deepcopy(payload["persisted"])
    orch_probe._keep_unprobed_policies(orch, copy.deepcopy(payload["existing"]), persisted, notice)
    out = {"persisted": persisted, "emits": emits}
elif op == "match_groups":
    emits = []
    def notice(name, old, new, sources):
        orch_probe._notice_policy_change(
            orch, "/tmp/assets.yaml", "ag",
            lambda text, compact=True, short=None, *, policy_change=False: emits.append({"text": text, "compact": compact, "short": short, "policyChange": policy_change}),
            name, old, new, sources,
        )
    existing = copy.deepcopy(payload["existing"])
    policy_groups = copy.deepcopy(payload["policyGroups"]) if payload.get("policyGroups") is not None else None
    matched_ids, persisted = orch_probe._match_sample_groups(
        orch, existing, copy.deepcopy(payload["result"]),
        threshold=payload["threshold"], exhausted_threshold=payload["exhaustedThreshold"],
        manual_reset=payload["manualReset"], now=now, policy_groups=policy_groups, notice=notice,
    )
    id_to_idx = {id(g): i for i, g in enumerate(existing)}
    out = {"matchedIds": sorted(id_to_idx[mid] for mid in matched_ids), "persistedGroups": persisted, "emits": emits}
elif op == "preserve_lock":
    keep, st = orch_probe._preserve_provider_lock(
        orch, copy.deepcopy(payload["p"]), copy.deepcopy(payload["existing"]),
        copy.deepcopy(payload["persisted"]), payload["st"],
        manual_reset=payload["manualReset"], exhausted_threshold=payload["exhaustedThreshold"], now=now,
    )
    out = {"keepProvErr": keep, "status": st}
elif op == "merge_group":
    writes = []
    emits = []
    tally = {}
    def fake_edit(ap, pid, fields, now=None, clear_keys=None):
        writes.append({"fields": copy.deepcopy(fields), "clear": list(clear_keys or [])})
    def emit(text, compact=True, short=None, *, policy_change=False):
        row = {"text": text, "compact": compact}
        if short is not None:
            row["short"] = short
        if policy_change:
            row["policyChange"] = True
        emits.append(row)
    orig_edit = orch.edit_provider
    orch.edit_provider = fake_edit
    try:
        worst = orch_probe._merge_group_sample(
            orch, copy.deepcopy(payload["p"]), copy.deepcopy(payload["result"]),
            cfg=copy.deepcopy(payload["cfg"]), ap=payload["assetsPath"], pid=payload["pid"],
            now=now, threshold=payload["threshold"], exhausted_threshold=payload["exhaustedThreshold"],
            manual_reset=payload["manualReset"], worst=payload["worst"], emit=emit, tally=tally,
        )
    finally:
        orch.edit_provider = orig_edit
    out = {"fields": writes[0]["fields"], "clear": writes[0]["clear"], "emits": emits, "tallyDelta": tally, "worst": worst}
elif op == "merge_account":
    writes = []
    emits = []
    tally = {}
    def fake_edit(ap, pid, fields, now=None, clear_keys=None):
        writes.append({"fields": copy.deepcopy(fields), "clear": list(clear_keys or [])})
    def emit(text, compact=True, short=None, *, policy_change=False):
        row = {"text": text, "compact": compact}
        if short is not None:
            row["short"] = short
        if policy_change:
            row["policyChange"] = True
        emits.append(row)
    orig_edit = orch.edit_provider
    orch.edit_provider = fake_edit
    try:
        worst = orch_probe._merge_account_sample(
            orch, copy.deepcopy(payload["p"]), copy.deepcopy(payload["result"]),
            ap=payload["assetsPath"], pid=payload["pid"],
            now=now, threshold=payload["threshold"], exhausted_threshold=payload["exhaustedThreshold"],
            manual_reset=payload["manualReset"], worst=payload["worst"], emit=emit, tally=tally,
        )
    finally:
        orch.edit_provider = orig_edit
    out = {"fields": writes[0]["fields"], "clear": writes[0]["clear"], "emits": emits, "tallyDelta": tally, "worst": worst}
else:
    raise ValueError(op)

print(json.dumps(out))
`;

function pyCall(payload: Record<string, unknown>): unknown {
  const res = spawnSync("python3", ["-c", PY_DRIVER, SCRIPTS_DIR], {
    input: JSON.stringify({ now: NOW_ISO, ...payload }),
    encoding: "utf8",
  });
  assert.equal(res.status, 0, res.stderr);
  return JSON.parse(res.stdout) as unknown;
}

void test("differential: probeWindowStatuses, summarizeGroups, recovery, quotaSamples", () => {
  for (const manualReset of [false, true]) {
    const sample = {
      used_percent: 100,
      window: "5h",
      windows: [
        { window: "info", used_percent: 99, informational: true },
        { window: "5h", used_percent: 100, resets_at: "2026-12-25T12:00:00Z" },
        { window: "7d", used_percent: 100, resets_at: "2026-12-26T00:00:00Z", status: "exhausted" },
        { window: "w2", used_percent: 100, resets_at: "2026-12-27T00:00:00Z" },
      ],
    };
    assert.deepEqual(
      probeWindowStatuses(sample, 80, 100, manualReset),
      pyCall({ op: "window_statuses", sample, low: 80, exhausted: 100, manualReset }),
    );
  }

  const groups: ProbeGroup[] = [
    { name: "unp", unprobed: true, status: "ok", used_percent: 0 },
    { name: "c1", exhausted_models: { m: "2026-12-26T00:00:00Z" } },
    { name: "e1", status: "exhausted", exhausted_until: "2026-12-26T02:00:00Z", used_percent: 100 },
    { name: "e2", status: "exhausted", exhausted_until: "2026-12-26T01:00:00Z", used_percent: 95 },
    { name: "low", status: "low", used_percent: 85, resets_at: "2026-12-25T12:00:00Z" },
  ];
  assert.deepEqual(summarizeGroups(groups, NOW), pyCall({ op: "summarize_groups", groups }));

  const prev = {
    status: "exhausted",
    exhausted_until: "2026-12-25T18:00:00Z",
    resets_at: "2026-12-25T12:00:00Z",
    used_percent: 60,
    window: "5h",
  };
  for (const c of [
    { status: "ok", pct: 0, window: "5h", resetsAt: null },
    { status: "low", pct: 65, window: "5h", resetsAt: "2026-12-25T14:00:00Z" },
    { status: "low", pct: 65, window: "5h", resetsAt: "2026-12-25T11:00:00Z" },
    { status: "exhausted", pct: 0, window: "reset", resetsAt: null },
  ]) {
    assert.equal(
      scopeRecoveredInProbe(prev, c.status, c.pct, c.window, c.resetsAt, NOW),
      pyCall({ op: "scope_recovered", prev, ...c }),
    );
    assert.equal(
      keepErrorExhaustion(prev, c.status, c.pct, c.window, c.resetsAt, NOW),
      pyCall({ op: "keep_error", prev, ...c }),
    );
  }

  const qResult = {
    groups: [
      {
        name: "G1",
        windows: [
          {
            window: "5h",
            used_percent: 12.5,
            resets_at: "2026-12-25T11:00:00Z",
            informational: true,
          },
          { window: "skip", used_percent: -1 },
        ],
      },
      { name: "G2", window: "7d", used_percent: 45, resets_at: null },
    ],
  };
  assert.deepEqual(
    quotaSamples("ag", qResult),
    pyCall({ op: "quota_samples", provider: "ag", result: qResult }),
  );
});

void test("differential: keepUnprobedPolicies, matchSampleGroups, preserveProviderLock", () => {
  const existing: ProbeGroup[] = [
    { name: "Alpha", models: ["m1", "m2"], policy: "preserve" },
    { name: "Alpha (unprobed)", models: ["m2"], policy: "avoid" },
    { name: "Alpha", models: ["m3"], policy: "ending" },
  ];
  const persisted: ProbeGroup[] = [{ name: "Alpha", models: ["m1"], status: "ok" }];
  const emits: ProbeEmit[] = [];
  const gotUnp = keepUnprobedPolicies(existing, persisted, (n, o, nw, s) =>
    noticePolicyChange("/tmp/assets.yaml", "ag", (e) => emits.push(e), n, o, nw, s),
  );
  const expUnp = pyCall({ op: "keep_unprobed", existing, persisted }) as {
    persisted: unknown;
    emits: ProbeEmit[];
  };
  assert.deepEqual(gotUnp, expUnp.persisted);
  assert.deepEqual(
    emits.map((e) => e.text),
    expUnp.emits.map((e) => e.text),
  );

  const mExisting: ProbeGroup[] = [
    {
      name: "Pool 1",
      models: ["m1"],
      status: "exhausted",
      exhausted_until: "2026-12-25T16:00:00Z",
      status_note: "quota hit",
      policy: "preserve",
    },
    { name: "Policy Only", models: ["m2"], policy: "avoid" },
  ];
  const mResult = {
    groups: [
      {
        name: "Pool 1",
        models: ["m1"],
        used_percent: 50,
        window: "5h",
        resets_at: "2026-12-25T12:00:00Z",
      },
      { name: "Pool 2", models: ["m2"], used_percent: 100, window: "5h" },
    ],
  };
  const mEmits: ProbeEmit[] = [];
  const gotMatch = matchSampleGroups(mExisting, mResult, {
    threshold: 80,
    exhaustedThreshold: 100,
    manualReset: true,
    now: NOW,
    policyGroups: mExisting,
    notice: (n, o, nw, s) =>
      noticePolicyChange("/tmp/assets.yaml", "ag", (e) => mEmits.push(e), n, o, nw, s),
  });
  const expMatch = pyCall({
    op: "match_groups",
    existing: mExisting,
    result: mResult,
    threshold: 80,
    exhaustedThreshold: 100,
    manualReset: true,
    policyGroups: mExisting,
  }) as { matchedIds: number[]; persistedGroups: unknown; emits: ProbeEmit[] };
  assert.deepEqual(gotMatch, {
    matchedIds: expMatch.matchedIds,
    persistedGroups: expMatch.persistedGroups,
  });
  assert.deepEqual(
    mEmits.map((e) => e.text),
    expMatch.emits.map((e) => e.text),
  );

  const pLock = {
    status: "exhausted",
    exhausted_until: "2026-12-25T20:00:00Z",
    status_note: "err",
  };
  for (const cand of [
    {
      existing: [{ name: "G", status: "exhausted", used_percent: null }],
      persisted: [{ name: "G", status: "ok", used_percent: 40 }],
      manualReset: false,
      st: "ok",
    },
    {
      existing: [{ name: "G", status: "exhausted", used_percent: 80 }],
      persisted: [{ name: "G", status: "low", used_percent: 100 }],
      manualReset: true,
      st: "low",
    },
    {
      existing: [{ name: "G", status: "exhausted", used_percent: 80 }],
      persisted: [{ name: "G", status: "ok", window: "reset", used_percent: 10 }],
      manualReset: false,
      st: "ok",
    },
    {
      existing: [{ name: "G", status: "exhausted", used_percent: 50 }],
      persisted: [{ name: "G", status: "low", used_percent: 85 }],
      manualReset: false,
      st: "low",
    },
  ]) {
    assert.deepEqual(
      preserveProviderLock(pLock, cand.existing, cand.persisted, cand.st, {
        manualReset: cand.manualReset,
        exhaustedThreshold: 100,
        now: NOW,
      }),
      pyCall({ op: "preserve_lock", p: pLock, ...cand, exhaustedThreshold: 100 }),
    );
  }
});

void test("differential: mergeGroupSample and mergeAccountSample match orch_probe.py", () => {
  const gp = {
    id: "ag",
    status: "exhausted",
    exhausted_until: "2026-12-25T20:00:00Z",
    status_note: "provider cap",
    groups: [
      {
        name: "G1",
        models: ["m1"],
        status: "ok",
        policy: "preserve",
        exhausted_models: { m1: "2026-12-26T00:00:00Z", stale: "2026-12-24T00:00:00Z" },
      },
      { name: "G2", models: ["m2"], status: "low", used_percent: 85, window: "5h" },
      {
        name: "Unp",
        models: ["m3"],
        policy: "avoid",
        exhausted_models: { m3: "2026-12-26T01:00:00Z" },
      },
    ],
  };
  const gResult = {
    groups: [
      {
        name: "G1",
        models: ["m1"],
        used_percent: 90,
        window: "5h",
        resets_at: "2026-12-25T15:00:00Z",
        windows: [{ window: "5h", used_percent: 90, resets_at: "2026-12-25T15:00:00Z" }],
      },
    ],
    unmatched: ["mystery-model"],
  };
  const gOpts = {
    cfg: { group: "G1" },
    assetsPath: "/tmp/assets.yaml",
    pid: "ag",
    now: NOW,
    threshold: 80,
    exhaustedThreshold: 100,
    manualReset: false,
    worst: 2,
  };
  assert.deepEqual(
    mergeGroupSample(gp, gResult, gOpts),
    pyCall({ op: "merge_group", p: gp, result: gResult, ...gOpts, now: NOW_ISO }),
  );

  for (const acc of [
    {
      p: {
        id: "claude",
        resets_day: 12,
        status: "exhausted",
        exhausted_until: "2026-12-25T19:00:00Z",
        resets_at: "2026-12-25T14:00:00Z",
        used_percent: 50,
        window: "5h",
      },
      result: {
        used_percent: 100,
        window: "5h",
        spend_observed: true,
        status_note: "$12 spent",
        windows: [
          { window: "5h", used_percent: 100, resets_at: "2026-12-25T14:00:00Z" },
          { window: "7d", used_percent: 20, informational: true },
        ],
      },
      manualReset: true,
    },
    {
      p: { id: "codex", status: "ok" },
      result: {
        used_percent: 100,
        window: "5h",
        resets_at: "2026-12-25T14:00:00Z",
        spend_observed: false,
      },
      manualReset: false,
    },
    {
      p: { id: "codex", status: "ok" },
      result: { used_percent: 25, window: "5h", spend_observed: true, status_note: "" },
      manualReset: false,
    },
  ]) {
    const aOpts = {
      assetsPath: "/tmp/assets.yaml",
      pid: acc.p.id,
      now: NOW,
      threshold: 80,
      exhaustedThreshold: 100,
      manualReset: acc.manualReset,
      worst: 0,
    };
    assert.deepEqual(
      mergeAccountSample(acc.p, acc.result, aOpts),
      pyCall({ op: "merge_account", p: acc.p, result: acc.result, ...aOpts, now: NOW_ISO }),
    );
  }
});
