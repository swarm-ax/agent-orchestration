import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";

import { guarded, handled } from "../commands-routing/types.ts";
import type { YamlMap, YamlValue } from "../core/yaml.ts";
import { Defer, modelGroup, type Now, resolver } from "../reviewer-selection/entry.ts";
import type { Row } from "./entry.ts";
import { capacityNote, capacityOverlay } from "./entry.ts";
import { asYaml, catalogOf, python, write } from "./synthetic.test.ts";

// Differential parity: Python's `overlay` and `capacity_lock_note` against the port.
const base = mkdtempSync(join(tmpdir(), "capacity-overlay-"));
after(() => rmSync(base, { recursive: true, force: true }));

/** Two models that share a spelling, so it resolves to neither. */
writeFileSync(
  join(base, "catalog.local.yaml"),
  "models:\n  - id: twin-one\n    aliases: [twin]\n  - id: twin-two\n    aliases: [twin]\n",
);
const catalog = catalogOf(base);
const resolve = resolver(catalog);

const NOW = "2026-12-10T12:00:00+00:00";
const PROVIDERS = ["codex", "Codex", "claude", "spare"];
const MODELS = [
  "gpt-6-2-sol",
  "codex:gpt-6-2-sol",
  "claude-opus-5-5",
  "claude-opus-5-5-20261001",
  "vendor/gpt-6-2-sol",
  "unrated-model",
  "twin",
  "codex:unrated-model",
  // Python filters a success by its "/" parts, so two prefixes keep it from ending a cooldown.
  "proxy:relay:gpt-6-2-sol",
];
const STAMPS = [
  "2026-12-10T11:00:00+00:00",
  "2026-12-10T11:30:00Z",
  "2026-12-10T12:00:00+00:00",
  "2026-12-10T12:30:00+00:00",
  "2026-12-10T11:00:00",
  "soon",
];
const ENDS = [
  "2026-12-10T11:59:00+00:00",
  "2026-12-10T12:00:00+00:00",
  "2026-12-10T12:00:59+00:00",
  "2026-12-10T12:05:00Z",
  "2026-12-10T13:00:00.500+00:00",
  "2026-12-10T14:00:00",
  "2026-12-10",
  undefined,
];
const ASSETS: Record<string, unknown>[] = [
  {},
  { providers: [] },
  { providers: [{ id: "codex", status: "ok" }, { id: "claude" }] },
  {
    providers: [
      {
        id: "codex",
        groups: [
          { name: "bare" },
          {
            name: "sol",
            models: ["gpt-6-2-sol"],
            // A cooldown that has ended, and one of another model.
            _capacity_models: {
              "gpt-6-2-sol": "2026-12-10T11:00:00+00:00",
              "claude-opus-5-5": "2026-12-10T13:00:00+00:00",
            },
            exhausted_models: { "gpt-6-2-sol": "2026-12-11T00:00:00+00:00" },
          },
        ],
      },
      {
        id: "claude",
        groups: [
          { name: "shared", models: ["claude-opus-5-5"], unprobed: true },
          {
            name: "gpt-6-2-sol",
            exhausted_models: { "claude-opus-5-5": "2026-12-10T12:01:00+00:00" },
          },
        ],
      },
    ],
  },
];

function ledger(seed: number): Row[] {
  let state = seed * 2654435761 + 11;
  const next = (n: number): number => {
    state = (state * 48271) % 2147483647;
    return state % n;
  };
  const pick = <T>(values: readonly T[]): T => values[next(values.length)] as T;
  const events = ["capacity", "capacity", "capacity", "complete", "capacity-success", "select"];
  return Array.from({ length: 1 + next(8) }, () => {
    const event = pick(events);
    const own = { event, provider: pick(PROVIDERS), model: pick(MODELS), ts: pick(STAMPS) };
    if (event === "capacity") return { ...own, until: pick(ENDS), step: next(3) };
    const outcome = pick(["ok", "ok", "rework", "failed"]);
    return { ...own, outcome, ...(next(3) === 0 ? { role: "reviewer" } : {}) };
  });
}

const script = String.raw`
import json, os, sys
os.environ["AO_LEDGER_CACHE"] = "0"
sys.path.insert(0, sys.argv[1])
import orch as core
from datetime import datetime
capacity = core._sibling_module("orch_capacity")
history = core._sibling_module("orch_selection_history")
catalog = core.load_catalog_with_local(core.DEF_CATALOG, os.path.join(sys.argv[2], "assets.yaml"))
resolve = core._catalog_model_resolver(catalog)
given = json.load(sys.stdin)
now = datetime.fromisoformat(given["now"])
out = []
for index in range(given["ledgers"]):
    rows = history.ranking_rows(core, os.path.join(sys.argv[2], str(index), "ledger.jsonl"))
    before = given["assets"][index % len(given["assets"])]
    after = capacity.overlay(core, before, catalog, "", now, rows=rows)
    notes = []
    for provider in after.get("providers") or []:
        for mid in given["models"]:
            model = resolve(mid)[0]
            group = core.model_group(provider, mid, model)
            note = capacity.capacity_lock_note(core, group, mid, model, now, now) if group else ""
            notes.append(note if note.startswith("capacity") else None)
    out.append({"changed": after is not before, "assets": after, "notes": notes})
json.dump(out, sys.stdout)
`;

const plain = (value: YamlValue): unknown => {
  if (Array.isArray(value)) return value.map(plain);
  return value instanceof Map
    ? Object.fromEntries([...value].map(([key, item]) => [key, plain(item)]))
    : value;
};

const CASES = 1500;
const now: Now = { ms: Date.parse(NOW), offsetMinutes: 0 };

void test("the cooldowns written onto the assets match Python's", () => {
  const ledgers = Array.from({ length: CASES }, (_, at) => ledger(at + 1));
  const folders = ledgers.map((rows, at) => write(base, at, rows));
  const expected = python(script, base, {
    ledgers: folders.length,
    assets: ASSETS,
    models: MODELS,
    now: NOW,
  }) as unknown[];
  const seen = new Set<string>();
  folders.forEach((_, at) => {
    const before = asYaml(ASSETS[at % ASSETS.length] ?? {});
    const kept = JSON.stringify(plain(before));
    const locked = capacityOverlay(before, ledgers[at] ?? [], resolve, now);
    assert.equal(JSON.stringify(plain(before)), kept, "the given assets are not changed");
    const providers = (locked.get("providers") ?? []) as YamlMap[];
    const notes = providers.flatMap((provider) =>
      MODELS.map((mid) => {
        const [model] = resolve(mid, true, true);
        return capacityNote(modelGroup(provider, mid, model), mid, model, now) ?? null;
      }),
    );
    const got = { changed: locked !== before, assets: plain(locked), notes };
    seen.add(`changed ${got.changed}`);
    if (notes.some((note) => note !== null)) seen.add("note");
    assert.deepEqual(got, expected[at], `ledger ${at}`);
  });
  assert.deepEqual([...seen].toSorted(), ["changed false", "changed true", "note"]);
});

void test("cooldowns preserve their offset and escalation still guards its wait message", () => {
  const rows = [
    {
      event: "capacity",
      provider: "codex",
      model: "gpt-6-2-sol",
      ts: STAMPS[0],
      until: "2026-12-10T15:00:00+02:00",
    },
  ];
  const assets = capacityOverlay(new Map(), rows, resolve, now);
  assert.ok(JSON.stringify(plain(assets)).includes("2026-12-10T15:00:00+02:00"));
  assert.throws(() => capacityOverlay(new Map(), rows, resolve, now, true), Defer);
  const naive = [{ ...rows[0], until: "2026-12-10T15:00:00" }];
  const local = { ...now, offsetMinutes: 120 };
  assert.ok(
    JSON.stringify(plain(capacityOverlay(new Map(), naive, resolve, local))).includes(
      "2026-12-10T15:00:00+02:00",
    ),
  );
  assert.throws(() => capacityOverlay(new Map(), naive, resolve, local, true), Defer);
});

void test("malformed cooldown configuration holds with an assets repair action", () => {
  const rows = [
    {
      event: "capacity",
      provider: "codex",
      model: "gpt-6-2-sol",
      ts: STAMPS[0],
      until: "2026-12-10T15:00:00Z",
    },
  ];
  for (const [groups, key, form] of [
    ["broken", "groups", "list"],
    [[{ name: "gpt-6-2-sol", exhausted_models: [] }], "exhausted_models", "mapping"],
  ] as const) {
    const assets = asYaml({ providers: [{ id: "codex", groups }] });
    const output = guarded(() => {
      capacityOverlay(assets, rows, resolve, now);
      return handled(0, []);
    });
    assert.equal(output.kind, "handled");
    assert.equal(output.exitCode, 1);
    assert.equal(
      output.stdout,
      `error: ${key} must be a ${form}\naction: make ${key} a ${form} in assets.yaml and rerun\n`,
    );
  }
});
