// Real-Python differentials for AC-16d2 against orch_probe.py (same JSON case, both sides).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import test from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../../tooling/process-timeout.fixture.ts";
import { deferralReason } from "../shared/result.ts";
import {
  matchSampleGroups,
  mergeAccountSample,
  mergeGroupSample,
  preserveProviderLock,
  type ProbeMergeOptions,
} from "./entry-probe-merge.ts";
import type { ProbeRecord } from "./entry-probe-sample.ts";

const SCRIPTS_DIR = resolve(import.meta.dirname, "../../../../skills/agent-orchestration/scripts");
const NOW_ISO = "2026-12-25T10:00:00+00:00";
const PAST = "2026-12-24T00:00:00Z";
const SOON = "2026-12-25T12:00:00Z";
const LATER = "2026-12-27T00:00:00Z";

type Json = Record<string, unknown>;
type Case = {
  op: "match" | "lock" | "group" | "account";
  provider: ProbeRecord;
  result: ProbeRecord;
  cfg: Json;
  manualReset: boolean;
  persisted: ProbeRecord[];
  status: string;
};

const PY_DRIVER = String.raw`
import copy, json, sys
sys.path.insert(0, sys.argv[1])
import orch, orch_probe

now = orch.get_now("${NOW_ISO}")
written = {}
def fake_edit(path, pid, fields, now=None, clear_keys=()):
    written.update(fields=fields, clear=list(clear_keys))
orch.edit_provider = fake_edit

def run(c):
    p, result = copy.deepcopy(c["provider"]), copy.deepcopy(c["result"])
    emits, tally = [], {}
    def emit(text, compact=True, short=None, *, policy_change=False):
        row = {"text": text, "compact": compact}
        if short is not None:
            row["short"] = short
        if policy_change:
            row["policyChange"] = True
        emits.append(row)
    lock = dict(manual_reset=c["manualReset"], exhausted_threshold=100, now=now)
    kw = dict(ap="/tmp/assets.yaml", pid="ag", threshold=80, worst=1, emit=emit, tally=tally, **lock)
    if c["op"] == "match":
        def notice(name, old, new, sources):
            orch_probe._notice_policy_change(orch, "/tmp/assets.yaml", "ag", emit, name, old, new, sources)
        existing = p.get("groups") or []
        ids, persisted = orch_probe._match_sample_groups(
            orch, existing, result, threshold=80, notice=notice, **lock)
        return {"matched": [i for i, g in enumerate(existing) if id(g) in ids], "persisted": persisted, "emits": emits}
    if c["op"] == "lock":
        keep, st = orch_probe._preserve_provider_lock(
            orch, p, p.get("groups") or [], c["persisted"], c["status"], **lock)
        return {"keep": keep, "status": st}
    written.clear()
    if c["op"] == "group":
        worst = orch_probe._merge_group_sample(orch, p, result, cfg=c["cfg"], **kw)
    else:
        worst = orch_probe._merge_account_sample(orch, p, result, **kw)
    return {"fields": written["fields"], "clear": written["clear"], "emits": emits, "tallyDelta": tally, "worst": worst}

print(json.dumps([run(c) for c in json.load(sys.stdin)]))
`;

function runTs(c: Case): unknown {
  const options: ProbeMergeOptions = {
    cfg: c.cfg,
    assetsPath: "/tmp/assets.yaml",
    providerId: "ag",
    now: { ms: Date.parse(NOW_ISO), offsetMinutes: 0 },
    threshold: 80,
    exhaustedThreshold: 100,
    manualReset: c.manualReset,
    worst: 1,
  };
  const existing = (c.provider.groups ?? []) as ProbeRecord[];
  if (c.op === "lock")
    return preserveProviderLock(c.provider, existing, c.persisted, c.status, options);
  if (c.op === "group") return mergeGroupSample(c.provider, c.result, options);
  if (c.op === "account") return mergeAccountSample(c.provider, c.result, options);
  const emits: unknown[] = [];
  const got = matchSampleGroups(existing, c.result, {
    ...options,
    notice: (name, old, next) => emits.push({ name, old, next }),
  });
  return {
    matched: existing.flatMap((g, i) => (got.matched.has(g) ? [i] : [])),
    persisted: got.persisted,
    emits,
  };
}

/** Deterministic generator: small pools so names, models and policies collide often. */
function cases(seed: number, count: number): Case[] {
  let state = seed;
  const next = (n: number): number => {
    state = (state * 48271) % 2147483647;
    return state % n;
  };
  const pick = <T>(xs: readonly T[]): T => xs[next(xs.length)] as T;
  const some = (pairs: [string, () => unknown, number?][]): Json =>
    Object.fromEntries(pairs.flatMap(([k, v, odds = 2]) => (next(odds) ? [[k, v()]] : [])));
  const percent = (): number => pick([0, 10, 50, 85, 100]);
  const reset = (): string => pick([PAST, SOON, LATER]);
  const window = (): string => pick(["5h", "7d", "reset"]);
  const status = (): string => pick(["ok", "low", "exhausted"]);
  const name = (): string => pick(["A", "a", "B", "C", "A (unprobed)"]);
  const models = (): string[] => [...new Set([pick(["m1", "m2"]), pick(["m2", "m3", "m4"])])];
  const lockPart = (): [string, () => unknown, number?][] => [
    ["status", () => pick(["exhausted", "exhausted", "ok"])],
    ["used_percent", percent],
    ["window", window],
    ["resets_at", reset],
    ["exhausted_until", reset],
    ["status_note", () => "limit", 3],
    ["unparsed", () => true, 4],
  ];
  const group = (): Json => ({
    name: name(),
    ...some([
      ["models", models, 4],
      ["policy", () => pick(["ending", "spend-first", "normal", "preserve", "avoid"])],
      ["unprobed", () => true, 6],
      ["exhausted_models", () => ({ [pick(["m1", "m3", "m9"])]: reset() }), 3],
      ...(next(3) ? lockPart() : []),
    ]),
  });
  const list = <T>(n: number, make: () => T): T[] => Array.from({ length: next(n) }, make);
  const sampleWindow = (): Json => ({
    window: window(),
    used_percent: percent(),
    ...some([
      ["resets_at", reset],
      ["status", () => "exhausted", 4],
      ["informational", () => true, 5],
    ]),
  });
  const sample = (): Json => ({
    used_percent: percent(),
    window: window(),
    ...some([
      ["resets_at", reset],
      ["windows", () => list(4, sampleWindow), 3],
    ]),
  });
  return Array.from({ length: count }, (_, i): Case => {
    const op = pick(["match", "lock", "group", "group", "account"] as const);
    const account = op === "account";
    return {
      op,
      provider: {
        ...some(lockPart()),
        ...some([
          ["resets_day", () => pick([0, 5, 31, 32, "5", true]), 3],
          ["groups", () => list(4, group), 8],
        ]),
      },
      result: account
        ? {
            ...sample(),
            ...some([
              ["status", () => "exhausted", 4],
              ["spend_observed", () => true],
              ["status_note", () => pick(["", "spend $1"])],
            ]),
          }
        : {
            groups: list(4, () => ({ name: name(), models: models(), ...sample() })),
            ...some([["unmatched", () => models(), 4]]),
          },
      cfg: i % 2 ? { group: "x" } : {},
      manualReset: next(3) === 0,
      persisted: list(4, () => ({
        name: name(),
        status: status(),
        ...some([
          ["used_percent", percent, 4],
          ["window", window],
          ["resets_at", reset],
          ["unprobed", () => true, 6],
        ]),
      })) as ProbeRecord[],
      status: status(),
    };
  });
}

void test("differential: merge functions match orch_probe.py on generated cases", () => {
  const all = cases(1618, 4000);
  const res = spawnSync("python3", ["-c", PY_DRIVER, SCRIPTS_DIR], {
    input: JSON.stringify(all),
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    timeout: PROCESS_HANG_TIMEOUT_MS,
  });
  assert.equal(res.status, 0, res.stderr);
  const expected = JSON.parse(res.stdout) as (Json & { emits?: Json[] })[];
  for (const [i, c] of all.entries()) {
    let got: unknown;
    try {
      got = runTs(c);
    } catch (error) {
      assert.fail(`case ${i} ${c.op}: ${deferralReason(error) ?? String(error)}`);
    }
    const exp = expected[i] ?? {};
    // matchSampleGroups hands notices to its caller, so compare the Python warning count only.
    if (c.op === "match") {
      const { emits, ...rest } = got as { emits: { old: unknown; next: unknown }[] };
      const { emits: warnings, ...wanted } = exp;
      assert.equal(JSON.stringify(rest), JSON.stringify(wanted), `case ${i} ${JSON.stringify(c)}`);
      assert.equal(emits.filter((e) => e.old !== e.next).length, warnings?.length, `case ${i}`);
    } else {
      assert.equal(JSON.stringify(got), JSON.stringify(exp), `case ${i} ${JSON.stringify(c)}`);
    }
  }
});
