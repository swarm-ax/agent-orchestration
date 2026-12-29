import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";

import { pythonRegex } from "../parity/regex.ts";
import { Defer, type Now } from "../reviewer-selection/entry.ts";
import { dueFollowups, expired, staleNote } from "./followups.ts";
import { matches } from "./need-match.ts";
import { asYaml, catalogOf, python } from "./synthetic.test.ts";

// Differential parity: Python's `due_followups`, `_due_lines` and stale count against the port.
const base = mkdtempSync(join(tmpdir(), "due-followups-"));
after(() => rmSync(base, { recursive: true, force: true }));

writeFileSync(
  join(base, "catalog.local.yaml"),
  "models:\n  - id: named-model\n    family: openai\n    name: Named One\n    aliases: [nick]\n    strengths: [UI-Design]\n    scores: { low: 45, high: 60, max: 90 }\n" +
    '  - id: dear-model\n    cost: emergency\n    scores: { low: 60 }\n  - id: unrated-model\n    rating: unrated\n    scores: { low: 60 }\n  - id: kin-less\n    scores: { low: 60 }\n  - id: blank-model\n    strengths: [""]\n    scores: { low: 30 }\n',
);
const catalog = catalogOf(base);

const NOW = "2026-12-10T12:00:00+00:00";
const MODELS = ["gpt-6-2-sol", "claude-opus-5-5", "named-model", "claude-sonnet-5-5", "unknown-x"];
/** Models a follow-up never goes to, or only through an odd strength. */
const ODD = ["dear-model", "unrated-model", "blank-model", "kin-less"];
const PROVIDERS = ["codex", "claude", "spare"];
const NEEDS = [
  "any",
  "*",
  "",
  "T1",
  "t2",
  "tier:T3",
  "t4",
  "!openai/t2",
  "!anthropic/T3",
  "!openai",
  "!openai/t9",
  "provider:codex",
  "provider:codex/T2",
  "provider:Codex/gpt-6-2-sol/T3",
  "provider:claude/shared/t2",
  "provider:codex/nick/t1",
  "provider:codex/Named One/t1",
  "provider:codex/a/b/c",
  "provider:codex/nick/t1/x",
  "!openai/ui-design",
  "!anthropic/ui-design",
  " ",
  "family:anthropic",
  "openai",
  "named-model",
  "ui-design",
  "nothing",
  " Any ",
];
const DATES = [
  "2026-12-10T11:00:00+00:00",
  "2026-12-03T12:00:00+00:00",
  "2026-12-03T11:59:59+00:00",
  "2026-12-09",
  "2026-12-11T00:00:00+00:00",
  "2026-11-01T00:00:00+00:00",
  NOW,
];

function generated(seed: number) {
  let state = seed * 2654435761 + 5;
  const next = (n: number): number => {
    state = (state * 48271) % 2147483647;
    return state % n;
  };
  const pick = <T>(values: readonly T[]): T => values[next(values.length)] as T;
  const maybe = <T>(value: T): T | undefined => (next(3) === 0 ? value : undefined);
  const scope = () => ({
    status: maybe(pick(["ok", "low", "exhausted"])),
    exhausted_until: maybe(pick(["2026-12-10T13:00:00+00:00", "2026-12-10T11:00:00+00:00"])),
  });
  const group = () => ({
    name: maybe(pick(["shared", "gpt-6-2-sol", "named-model"])),
    models: maybe([pick([...MODELS, ...ODD]), pick(MODELS)]),
    ...(next(2) === 0 ? scope() : {}),
    exhausted_models: maybe({
      [pick(MODELS)]: pick(["2026-12-10T13:00:00+00:00", "2026-12-10T11:00:00+00:00"]),
    }),
  });
  const providers = PROVIDERS.slice(0, next(4)).map((id) => ({
    id,
    ...(next(2) === 0 ? scope() : {}),
    pay_per_use: next(8) === 0 ? true : undefined,
    efforts: maybe(pick([["low"], ["low", "high"], ["high", "max"]])),
    groups: maybe([group(), group()]),
    model_policy: undefined,
  }));
  // A long queue of one need overflows the list of refs; many kinds overflow the list of lines.
  const long = next(12) === 0;
  const followups = Array.from({ length: long ? 30 : next(16) }, (_, at) => ({
    kind: long
      ? pick(["resume", `kind-${next(14)}`])
      : next(8) === 0
        ? undefined
        : pick(["resume", "preferred-review", "ui-review"]),
    ref: next(9) === 0 ? undefined : `item-${at}`,
    needs: long ? "any" : pick(NEEDS),
    recorded_at: long ? DATES[0] : pick(DATES),
    after: maybe(pick(DATES)),
    // Year 0 is no date to Python; `recorded_at` still dates the entry.
    seen_at: maybe(pick([...DATES, "0000-01-01"])),
    on_recovery: maybe(pick([true, false])),
    fail_on_low: maybe(pick([true, false])),
  }));
  const preferences = {
    followups: maybe({ expire_after_days: pick([0, 1, 7, 30, 2 ** 31 - 1, 2 ** 31]) }),
    tier_floors: maybe({ T2: 55 }),
    models: maybe({ avoid: [pick(MODELS)] }),
  };
  const offers = [...MODELS, ...MODELS, ...ODD];
  const available = Array.from(
    { length: next(5) },
    () => `${pick([...PROVIDERS, "Codex"])}:${pick(offers)}`,
  );
  // Drops the unset keys, as a written file would.
  return JSON.parse(
    JSON.stringify({ assets: { providers, followups, preferences }, available }),
  ) as {
    assets: object;
    available: string[];
  };
}

const script = String.raw`
import json, os, sys
sys.path.insert(0, sys.argv[1])
import orch as core
from datetime import datetime
followups = core._sibling_module("orch_followups")
catalog = core.load_catalog_with_local(core.DEF_CATALOG, os.path.join(sys.argv[2], "assets.yaml"))
given = json.load(sys.stdin)
now = datetime.fromisoformat(given["now"])
out = []
for case in given["cases"]:
    assets = case["assets"]
    due = core.due_followups(catalog, assets, now, available=case["available"])
    out.append({"lines": followups._due_lines(core, due, catalog, assets, case["available"]),
                "due": [fu.get("ref") for fu, _ in due],
                "stale": sum(core._expired_followup(fu, assets, now) for fu in assets.get("followups") or [])})
json.dump(out, sys.stdout)
`;

const CASES = 4000;
const now: Now = { ms: Date.parse(NOW), offsetMinutes: 0 };

void test("the due follow-ups and the stale count match Python's", () => {
  const cases = Array.from({ length: CASES }, (_, at) => generated(at + 1));
  const expected = python(script, base, { cases, now: NOW }) as unknown[];
  const seen = new Set<string>();
  cases.forEach(({ assets, available }, at) => {
    const given = asYaml(assets);
    const due = dueFollowups(catalog, given, available, now);
    const note = staleNote(given, now);
    const got = {
      lines: due.lines(),
      due: due.entries.map((entry) => entry.get("ref") ?? null),
      stale: note === undefined ? 0 : Number(note.split(" ")[1]),
    };
    if (got.lines.length > 0) seen.add("due");
    if (got.lines.some((line) => line.includes("more ("))) seen.add("capped");
    if (got.lines.some((line) => line.includes(" ("))) seen.add("group");
    if (got.stale > 0) seen.add("stale");
    assert.deepEqual(got, expected[at], `case ${at}`);
  });
  assert.deepEqual([...seen].toSorted(), ["capped", "due", "group", "stale"]);
});

void test("held entries print nothing, and what only Python can settle defers", () => {
  const entry = { kind: "resume", ref: "a", needs: "any", recorded_at: DATES[0] };
  const given = asYaml({ followups: [entry] });
  const due = dueFollowups(catalog, given, ["codex:gpt-6-2-sol"], now);
  assert.deepEqual(due.lines(), ["followup due: [resume] via codex: a"]);
  assert.deepEqual(due.lines(new Set(due.entries)), []);
  const undated = asYaml({ followups: [{ ...entry, recorded_at: undefined }] });
  assert.throws(() => staleNote(undated, now), Defer);
  const zero = asYaml({ followups: [{ ...entry, recorded_at: "0000-01-01" }] });
  assert.throws(() => staleNote(zero, now), Defer);
  const approved = asYaml({ preferences: { approved_emergency: [{}] } });
  assert.throws(() => dueFollowups(catalog, approved, [], now), Defer);
});

void test("weekly and Unicode follow-ups keep their readiness and expiry rules", () => {
  const entry = { kind: "révision", ref: "réf", needs: "interface-é", recorded_at: "2026-W50-3" };
  const model = { id: "m1", family: "test", strengths: ["INTERFACE-É"], scores: { high: 55 } };
  const offered = ["codex:m1"];
  const own = asYaml({ models: [model] });
  assert.deepEqual(dueFollowups(own, asYaml({ followups: [entry] }), offered, now).lines(), [
    "followup due: [révision] via codex: réf",
  ]);
  const stale = asYaml({ followups: [{ ...entry, recorded_at: "2026-W49-2", seen_at: 7 }] });
  assert.match(staleNote(stale, now) ?? "", pythonRegex("1 stale"));
  assert.equal(staleNote(asYaml({ followups: "broken" }), now), undefined);
});

void test("an offset under one second still counts in the age of a follow-up", () => {
  // Python 3.13 keeps the half second; 3.12 and 3.14 read the offset as UTC.
  const entry = asYaml({ recorded_at: "2028-02-29T12:00:00-00:00:00.500000" });
  const end = Date.UTC(2028, 2, 7, 12);
  const at = (ms: number) => expired(entry, asYaml({}), { ms, offsetMinutes: 0 });
  assert.deepEqual([at(end + 250), at(end + 500), at(end + 501)], [false, false, true]);
});

void test("follow-up selectors accept the same non-string catalog values as Python", () => {
  const model = { id: 123, name: 456, aliases: [789], strengths: [321, true, null, ["a"]] };
  const cases = [
    { model, need: "123" },
    { model, need: "provider:pool/123/any" },
    { model, need: "provider:pool/456/any" },
    { model, need: "provider:pool/789/any" },
    { model, need: "provider:pool/654/any" },
    { model, need: "321" },
    { model, need: "true" },
    { model, need: "none" },
    { model, need: "['a']" },
    { model, need: "" },
    { model: { ...model, strengths: "ui" }, need: "u" },
    { model: { ...model, strengths: { ui: true } }, need: "ui" },
    { model: { ...model, aliases: "ui" }, need: "provider:pool/u/any" },
    { model: { ...model, aliases: { ui: true } }, need: "provider:pool/ui/any" },
  ];
  const expected = python(
    `
import json, os, sys
os.environ["HOME"] = sys.argv[2]
sys.path.insert(0, sys.argv[1])
import orch as core
json.dump([core._model_matches_need(case["model"], case["need"], provider_id="pool")
           for case in json.load(sys.stdin)], sys.stdout)
`,
    base,
    cases,
  );
  const actual = cases.map(({ model: candidate, need }) =>
    matches(
      need,
      { model: asYaml(candidate), blocked: new Set(), provider: "pool", group: undefined },
      new Map(),
    ),
  );
  assert.deepEqual(
    expected,
    cases.map(({ need }) => !["provider:pool/654/any", ""].includes(need)),
  );
  assert.deepEqual(actual, expected);
});
