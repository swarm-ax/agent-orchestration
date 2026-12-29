import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import test from "node:test";

import {
  keepErrorExhaustion,
  keepUnprobedPolicies,
  noticePolicyChange,
  probeWindowStatuses,
  quotaSamples,
  restrictivePolicy,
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
elif op == "restrictive_policy":
    out = orch._harness_config().restrictive_policy(payload["policies"])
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
    { status: "low", pct: 65, window: "5h", resetsAt: "2026-W52-5T12:00:00.000001Z" },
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

void test("differential: keepUnprobedPolicies and noticePolicyChange match orch_probe.py", () => {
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
});

void test("differential: restrictivePolicy and identical spend-first unprobed merge", () => {
  for (const policies of [["ending"], ["spend-first"], ["normal"], ["ending", "spend-first"]]) {
    assert.equal(restrictivePolicy(policies), pyCall({ op: "restrictive_policy", policies }));
  }
  const existing: ProbeGroup[] = [
    { name: "Spend A", models: ["m2"], policy: "spend-first" },
    { name: "Spend B", models: ["m2"], policy: "spend-first" },
  ];
  const persisted: ProbeGroup[] = [{ name: "Main", models: ["m1"], status: "ok" }];
  const emits: ProbeEmit[] = [];
  const got = keepUnprobedPolicies(existing, persisted, (n, o, nw, s) =>
    noticePolicyChange("/tmp/assets.yaml", "ag", (e) => emits.push(e), n, o, nw, s),
  );
  const exp = pyCall({ op: "keep_unprobed", existing, persisted }) as {
    persisted: unknown;
    emits: ProbeEmit[];
  };
  assert.deepEqual(got, exp.persisted);
  assert.deepEqual(emits, []);
  assert.deepEqual(exp.emits, []);
});
