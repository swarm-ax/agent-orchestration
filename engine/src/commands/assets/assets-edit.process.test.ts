// Suite 1 differential tests for K2b assets.yaml line-editing primitives against Python.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { splitLines, type YamlValue } from "../../core/yaml.ts";
import {
  editProviderLines,
  finalizeAssetsText,
  formatYamlField,
  prepareAssetsLines,
  providersSpan,
  topSectionSpan,
  updateTopUpdated,
  writeApprovalLists,
  yamlScalar,
} from "./entry.ts";
import type { YamlFieldValue, YamlScalarInput } from "./entry.ts";

const SEED = 0x0618_a2b1;
const SEED_LABEL = `seed=0x${SEED.toString(16)}`;
const REPO_ROOT = new URL("../../../../", import.meta.url);
const NOW = "2026-12-25T00:00:00+00:00";

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b_79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function at<T>(items: readonly T[], index: number, label = "index"): T {
  const item = items[index];
  if (item === undefined) throw new Error(`${SEED_LABEL}: missing ${label} ${index}`);
  return item;
}
const pick = <T>(rng: () => number, items: readonly T[]): T =>
  at(items, Math.floor(rng() * items.length), "pick");
const chance = (rng: () => number, p: number): boolean => rng() < p;

const PYTHON_ORACLE = String.raw`
import datetime, json, os, sys, tempfile
sys.path.insert(0, "skills/agent-orchestration/scripts")
import orch, orch_assets_edit
req = json.load(sys.stdin)
out = {"updated": [], "provider": [], "approvals": [], "sections": [], "scalars": [], "fields": []}
for case in req["updated"]:
    lines = list(case["lines"])
    orch_assets_edit._update_top_updated(orch, lines, case["nowIso"])
    out["updated"].append(lines)
for case in req["provider"]:
    with tempfile.NamedTemporaryFile("w", encoding="utf-8", suffix=".yaml", delete=False) as fh:
        path = fh.name
        if case["rawText"] is not None: fh.write(case["rawText"])
    try:
        if case["rawText"] is None: os.unlink(path)
        now = datetime.datetime.fromisoformat(case["nowIso"])
        orch_assets_edit.edit_provider(orch, path, case["pid"], case["fields"], now=now, clear_keys=tuple(case["clearKeys"]))
        with open(path, encoding="utf-8") as fh: out["provider"].append({"ok": True, "text": fh.read()})
    except Exception as exc:
        out["provider"].append({"ok": False, "err": type(exc).__name__, "msg": str(exc)})
    finally:
        for p in (path, path + ".lock"):
            if os.path.exists(p): os.unlink(p)
for case in req["approvals"]:
    lines = list(case["lines"])
    orch_assets_edit._write_approval_lists(orch, lines, case["updates"])
    out["approvals"].append(lines)
for case in req["sections"]:
    out["sections"].append({"providers": list(orch_assets_edit._providers_span(case["lines"])), "top": list(orch_assets_edit._top_section_span(case["lines"], case["key"]))})
out["scalars"] = [orch_assets_edit._yaml_scalar(v) for v in req["scalars"]]
out["fields"] = [orch_assets_edit._format_yaml_field(c["ind"], c["key"], c["val"]) for c in req["fields"]]
print(json.dumps(out, ensure_ascii=False))
`;

interface UpdatedCase {
  label: string;
  lines: string[];
  nowIso: string;
}
interface ProviderCase {
  label: string;
  rawText: string | null;
  pid: string;
  fields: Record<string, YamlFieldValue>;
  clearKeys: string[];
  nowIso: string;
}
interface ApprovalCase {
  label: string;
  lines: string[];
  updates: Record<string, unknown[]>;
}
interface SectionCase {
  label: string;
  lines: string[];
  key: string;
}
interface FieldCase {
  label: string;
  ind: number;
  key: string;
  val: YamlFieldValue;
}
interface OracleOutput {
  updated: string[][];
  provider: ({ ok: true; text: string } | { ok: false; err: string; msg: string })[];
  approvals: string[][];
  sections: { providers: [number | null, number | null]; top: [number | null, number | null] }[];
  scalars: string[];
  fields: string[][];
}

const PROVIDERS = ["codex", "claude", "gemini", "cursor", "pool-a", "team_b"] as const;
const STATUSES = ["ok", "low", "exhausted"] as const;
const NON_ASCII = ["café", "日本語", "naïve", "€12", "reset → soon", "note — ok", "alpha·beta"];
const COMMENTS = ["", " # keep comment", "  # inline café", " # note", "   ", " # a: b # c"];
const UNKNOWN_KEYS = ["custom_flag", "owner_note", "region", "tier_hint", "x_meta"];

function makeProviderBlock(rng: () => number, pid: string, indent = 2): string[] {
  const pad = " ".repeat(indent);
  const sub = " ".repeat(indent + 2);
  const lines = [`${pad}- id: ${pid}${chance(rng, 0.35) ? pick(rng, COMMENTS) : ""}`];
  if (chance(rng, 0.25)) lines.push(`${sub}# comment inside ${pid}`);
  if (chance(rng, 0.8)) lines.push(`${sub}status: ${pick(rng, STATUSES)}${pick(rng, COMMENTS)}`);
  if (chance(rng, 0.5))
    lines.push(`${sub}status_note: "${pick(rng, NON_ASCII)}"${pick(rng, COMMENTS)}`);
  if (chance(rng, 0.45)) lines.push(`${sub}exhausted_until: 2026-12-26T01:02:03+00:00`);
  if (chance(rng, 0.4)) lines.push(`${sub}unparsed: true`);
  if (chance(rng, 0.4)) lines.push(`${sub}aliases: [${pid}-alt, ${pid}-2]`);
  if (chance(rng, 0.5)) {
    const uk = pick(rng, UNKNOWN_KEYS);
    if (chance(rng, 0.5)) lines.push(`${sub}${uk}: "${pick(rng, NON_ASCII)}"`);
    else
      lines.push(
        `${sub}${uk}:`,
        `${sub}  nested_a: 1`,
        `${sub}  # nested comment`,
        `${sub}  nested_b: [${pick(rng, ["x", "y"])}, "z"]`,
      );
  }
  if (chance(rng, 0.4)) {
    lines.push(`${sub}groups:`, `${sub}  - name: default`, `${sub}    models: [m1, m2]`);
    if (chance(rng, 0.5)) lines.push(`${sub}    status: ${pick(rng, STATUSES)}`);
    if (chance(rng, 0.5))
      lines.push(`${sub}    exhausted_models: {"m1": 2026-12-26T02:00:00+00:00}`);
  }
  if (chance(rng, 0.4)) lines.push("");
  return lines;
}

function generateUpdatedCases(rng: () => number): UpdatedCase[] {
  return Array.from({ length: 60 }, (_, i) => {
    const lines: string[] = [];
    if (chance(rng, 0.35)) lines.push("# leading header comment");
    if (chance(rng, 0.7)) lines.push(`version: ${pick(rng, [1, 2])}${pick(rng, COMMENTS)}`);
    const mode = i % 5;
    if (mode === 0) lines.push(`updated: 2026-12-20T00:00:00+00:00${pick(rng, COMMENTS)}`);
    else if (mode === 1) lines.push(`updated:2026-12-20T00:00:00+00:00${pick(rng, COMMENTS)}`);
    else if (mode === 2) lines.push(`updated:   ${pick(rng, COMMENTS)}`);
    else if (mode === 3) lines.push("providers:", "  - id: codex");
    if (chance(rng, 0.5)) lines.push("providers:");
    if (chance(rng, 0.3)) lines.push("updated: 2026-12-19T00:00:00+00:00");
    return {
      label: `updated#${i}`,
      lines,
      nowIso: `2026-12-25T10:11:${String(i % 60).padStart(2, "0")}+00:00`,
    };
  });
}

function generateProviderFields(rng: () => number): {
  fields: Record<string, YamlFieldValue>;
  clearKeys: string[];
} {
  const fields: Record<string, YamlFieldValue> = { status: pick(rng, STATUSES) };
  if (chance(rng, 0.55)) {
    fields.status_note = pick(rng, [
      "ok",
      `wait for "${pick(rng, NON_ASCII)}"`,
      "true",
      "null",
      "~",
      "",
      "rate: limit, retry #1",
      pick(rng, NON_ASCII),
    ]);
  }
  if (chance(rng, 0.35)) fields.exhausted_until = "2026-12-27T12:00:00+00:00";
  if (chance(rng, 0.25)) fields.exhausted_until = null;
  if (chance(rng, 0.25)) fields.unparsed = chance(rng, 0.5);
  if (chance(rng, 0.25)) fields.retry_count = Math.floor(rng() * 10);
  if (chance(rng, 0.2))
    fields.tags = chance(rng, 0.3) ? [] : ["alpha", "true", `k "${pick(rng, NON_ASCII)}"`];
  if (chance(rng, 0.45)) {
    fields.groups = [
      {
        name: "g1",
        models: ["m-1", "a b", "true", ""],
        policy: pick(rng, ["normal", "preserve"]),
        exhausted_models: chance(rng, 0.5) ? { 'm"1': "2026-12-27T01:00:00+00:00", m2: null } : {},
        windows: chance(rng, 0.5)
          ? [
              { label: "5h", used_pct: 42.5, resets_at: "2026-12-25T15:00:00+00:00" },
              { label: `7d ${pick(rng, NON_ASCII)}`, used_pct: 0, note: null },
            ]
          : [],
        flag: chance(rng, 0.5),
      },
      { name: "g2", models: [], status: pick(rng, STATUSES), skipped: null },
    ];
  }
  const clearKeys = ["exhausted_until", "status_note", "unparsed", "nonexistent_key"].filter(() =>
    chance(rng, 0.3),
  );
  return { fields, clearKeys };
}

function buildProviderDoc(rng: () => number, i: number): { rawText: string; pid: string } {
  const chosen = new Set<string>();
  const count = 1 + Math.floor(rng() * 3);
  while (chosen.size < count) chosen.add(pick(rng, PROVIDERS));
  const ids = [...chosen];
  const indent = chance(rng, 0.2) ? 4 : 2;
  const lines: string[] = [];
  if (chance(rng, 0.4)) lines.push(`# file comment ${pick(rng, NON_ASCII)}`);
  if (chance(rng, 0.85)) lines.push(`version: 1${chance(rng, 0.3) ? pick(rng, COMMENTS) : ""}`);
  if (chance(rng, 0.8))
    lines.push(`updated: 2026-12-24T00:00:00+00:00${chance(rng, 0.4) ? pick(rng, COMMENTS) : ""}`);
  if (chance(rng, 0.3)) lines.push("preferences:", "  below_tier: stage");
  lines.push(`providers:${chance(rng, 0.35) ? pick(rng, COMMENTS) : ""}`);
  if (chance(rng, 0.25)) lines.push("# section comment");
  for (const id of ids) lines.push(...makeProviderBlock(rng, id, indent));
  if (chance(rng, 0.35))
    lines.push("# trailing comment", "followups:", "  - id: f1", "    kind: resume");
  if (chance(rng, 0.4)) lines.push("", "");
  const firstId = at(ids, 0, "id");
  const pid = chance(rng, 0.2)
    ? firstId.toUpperCase()
    : chance(rng, 0.15)
      ? `${firstId}-alt`
      : chance(rng, 0.25)
        ? `new-pool-${i}`
        : pick(rng, ids);
  return { rawText: lines.join("\n") + "\n", pid };
}

function generateProviderCases(rng: () => number): ProviderCase[] {
  return Array.from({ length: 160 }, (_, i) => {
    const nowIso = `2026-12-25T12:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}+00:00`;
    const { fields, clearKeys } = generateProviderFields(rng);
    let rawText: string | null = "";
    let pid: string = pick(rng, PROVIDERS);
    if (i < 5) rawText = null;
    else if (i >= 10 && i < 20)
      rawText = "# no providers\nversion: 1\npreferences:\n  pay_per_use: never\n\n";
    else if (i >= 20) ({ rawText, pid } = buildProviderDoc(rng, i));
    return { label: `provider#${i}(${pid})`, rawText, pid, fields, clearKeys, nowIso };
  });
}

function generateApprovalEntry(rng: () => number): Record<string, unknown> {
  return {
    provider: pick(rng, PROVIDERS),
    model: pick(rng, ["m1", "gpt-5", "claude-opus"]),
    until: pick(rng, ["2026-12-30T00:00:00+00:00", "next-reset", null]),
    note: pick(rng, ["approved", ...NON_ASCII, 'quote "test" \\ path']),
    active: chance(rng, 0.5),
    count: Math.floor(rng() * 5),
    ...(chance(rng, 0.35) ? { meta: { scope: "pr", tags: ["a", "b"] } } : {}),
  };
}

function makeApprovalList(rng: () => number, emptyProb: number): unknown[] {
  return chance(rng, emptyProb)
    ? []
    : Array.from({ length: 1 + Math.floor(rng() * 2) }, () => generateApprovalEntry(rng));
}

function makeBlockApprovalLines(rng: () => number): string[] {
  const indent = chance(rng, 0.3) ? 4 : 2;
  const pad = " ".repeat(indent);
  const itemPad = " ".repeat(indent + 2);
  const c = () => (chance(rng, 0.4) ? pick(rng, COMMENTS) : "");
  const lines = ["version: 1", `preferences:${c()}`];
  if (chance(rng, 0.3)) lines.push(`${pad}# comment before children`);
  lines.push(`${pad}pay_per_use: never${c()}`);
  if (chance(rng, 0.6)) {
    lines.push(
      `${pad}approved_fast:${c()}`,
      `${itemPad}- {"old": "entry", "note": "${pick(rng, NON_ASCII)}"}`,
    );
    if (chance(rng, 0.4)) lines.push("");
    if (chance(rng, 0.3)) lines.push(`${itemPad}# inside list comment`);
  } else lines.push(`${pad}approved_fast: []${c()}`);
  lines.push(`${pad}approved_emergency:${c()}`, `${itemPad}- {"provider": "codex"}`);
  if (chance(rng, 0.4)) lines.push(`${pad}# comment between siblings`);
  if (chance(rng, 0.5)) lines.push(`${pad}below_tier: stage`);
  if (chance(rng, 0.5)) lines.push("providers:", "  - id: codex");
  return lines;
}

function generateApprovalCases(rng: () => number): ApprovalCase[] {
  return Array.from({ length: 100 }, (_, i) => {
    const updates: Record<string, unknown[]> = {};
    if (chance(rng, 0.8)) updates.approved_fast = makeApprovalList(rng, 0.25);
    if (Object.keys(updates).length === 0 || chance(rng, 0.5))
      updates.approved_emergency = makeApprovalList(rng, 0.3);
    if (i < 30) {
      const sibling = chance(rng, 0.5) ? 'below_tier: "stage", ' : "'pay_per_use': never, ";
      const comment = chance(rng, 0.5) ? pick(rng, COMMENTS) : "";
      const line = `preferences: {${sibling}approved_fast: [], "approved_emergency": [{"old": 1}]}${comment}`;
      return {
        label: `approvals-inline#${i}`,
        lines: ["version: 1", line, "providers:"],
        updates,
      };
    }
    return { label: `approvals-block#${i}`, lines: makeBlockApprovalLines(rng), updates };
  });
}

const SECTION_CASES: SectionCase[] = [
  { label: "empty", lines: [], key: "followups" },
  {
    label: "with-trailing-comment",
    lines: [
      "version: 1",
      "providers: # list",
      "  - id: codex",
      "",
      "# tail",
      "followups: [] # empty",
      "  # ignored",
      "# after",
      "other: 1",
    ],
    key: "followups",
  },
  {
    label: "providers-comment-lines",
    lines: ["providers:", "  - id: a", "# mid", "  - id: b", "", "other: 1"],
    key: "providers",
  },
  { label: "tab-stops-section", lines: ["providers:", "  - id: a", "\tbad: 1"], key: "providers" },
  { label: "missing", lines: ["version: 1", "followups: [a]"], key: "followups" },
];

const SCALAR_INPUTS: readonly YamlScalarInput[] = [
  true,
  false,
  0,
  42,
  -7,
  3.5,
  null,
  "",
  "ok",
  "true",
  "false",
  "null",
  "~",
  "2026-12-25T00:00:00+00:00",
  "a/b:c+d_e.f-g",
  "has space",
  'has "quotes"',
  "café",
];

const FIELD_CASES: FieldCase[] = [
  { label: "bool-top", ind: 4, key: "flag", val: true },
  { label: "bool-false-top", ind: 4, key: "flag", val: false },
  { label: "empty-list", ind: 4, key: "tags", val: [] },
  { label: "scalar-list", ind: 4, key: "tags", val: ["a", "true", 'x "y"', 3, true, null] },
  {
    label: "nested-list-of-dicts",
    ind: 4,
    key: "groups",
    val: [
      {
        name: "g",
        models: ["m1", "m 2"],
        empty: [],
        windows: [{ k: "5h", v: 12.5, skip: null }],
        meta: { 'a"b': "c", n: null },
        ok: false,
      },
      { only_none: null },
    ],
  },
  { label: "string-top", ind: 2, key: "status_note", val: "café → ok" },
];

function runPython(payload: Record<string, unknown>, home: string): OracleOutput {
  const result = spawnSync("python3", ["-c", PYTHON_ORACLE], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    env: {
      ...process.env,
      HOME: home,
      XDG_CONFIG_HOME: join(home, ".config"),
      PYTHONIOENCODING: "utf-8",
    },
    input: JSON.stringify(payload),
    maxBuffer: 64 * 1024 * 1024,
  });
  assert.equal(result.status, 0, `${SEED_LABEL}: python failed: ${result.stderr}`);
  return JSON.parse(result.stdout) as OracleOutput;
}

function toYamlMap(obj: Record<string, unknown>): YamlValue {
  return new Map<string, YamlValue>(Object.entries(obj).map(([k, v]) => [k, toYamlValue(v)]));
}
function toYamlValue(value: unknown): YamlValue {
  if (
    value === null ||
    typeof value === "boolean" ||
    typeof value === "number" ||
    typeof value === "string"
  )
    return value;
  if (Array.isArray(value)) return value.map((item) => toYamlValue(item));
  return toYamlMap(value as Record<string, unknown>);
}
function toUpdatesMap(updates: Record<string, unknown[]>): Map<string, YamlValue[]> {
  return new Map(Object.entries(updates).map(([k, v]) => [k, v.map((item) => toYamlValue(item))]));
}

await test(`Suite 1 differential parity (${SEED_LABEL})`, () => {
  const rng = mulberry32(SEED);
  const updated = generateUpdatedCases(rng);
  const provider = generateProviderCases(rng);
  const approvals = generateApprovalCases(rng);
  const envTmp = process.env.TMPDIR;
  const home = mkdtempSync(
    join(envTmp !== undefined && envTmp !== "" ? envTmp : tmpdir(), "ao-k2b-suite1-"),
  );

  try {
    const oracle = runPython(
      {
        updated,
        provider,
        approvals,
        sections: SECTION_CASES,
        scalars: SCALAR_INPUTS,
        fields: FIELD_CASES,
      },
      home,
    );
    const totalCases =
      updated.length +
      provider.length +
      approvals.length +
      SECTION_CASES.length +
      SCALAR_INPUTS.length +
      FIELD_CASES.length;
    assert.ok(totalCases >= 300, `${SEED_LABEL}: expected >= 300 cases, got ${totalCases}`);

    for (const [i, c] of updated.entries())
      assert.deepEqual(
        updateTopUpdated(c.lines, c.nowIso),
        oracle.updated[i],
        `${SEED_LABEL}: ${c.label}`,
      );
    for (const [i, c] of provider.entries()) {
      const py = at(oracle.provider, i, "oracle.provider");
      assert.equal(py.ok, true, `${SEED_LABEL}: python failed ${c.label}: ${py.ok ? "" : py.msg}`);
      const original = prepareAssetsLines(c.rawText ?? undefined, c.nowIso);
      const rawOriginal = c.rawText === null ? [] : splitLines(c.rawText);
      const edited = editProviderLines(original, c.pid, c.fields, c.nowIso, c.clearKeys);
      const out = finalizeAssetsText(rawOriginal, edited);
      assert.equal(out ?? c.rawText, py.text, `${SEED_LABEL}: ${c.label}`);
    }
    for (const [i, c] of approvals.entries())
      assert.deepEqual(
        writeApprovalLists(c.lines, toUpdatesMap(c.updates)),
        oracle.approvals[i],
        `${SEED_LABEL}: ${c.label}`,
      );
    for (const [i, c] of SECTION_CASES.entries()) {
      const expected = at(oracle.sections, i, "oracle.sections");
      assert.deepEqual(
        providersSpan(c.lines),
        expected.providers,
        `${SEED_LABEL}: ${c.label} providers`,
      );
      assert.deepEqual(
        topSectionSpan(c.lines, c.key),
        expected.top,
        `${SEED_LABEL}: ${c.label} top`,
      );
    }
    for (const [i, v] of SCALAR_INPUTS.entries())
      assert.equal(yamlScalar(v), oracle.scalars[i], `${SEED_LABEL}: scalar#${i}`);
    for (const [i, c] of FIELD_CASES.entries())
      assert.deepEqual(
        formatYamlField(c.ind, c.key, c.val),
        oracle.fields[i],
        `${SEED_LABEL}: ${c.label}`,
      );
    assert.equal(finalizeAssetsText(["a: 1"], ["a: 1"]), undefined);
    assert.equal(finalizeAssetsText(["a: 1"], ["a: 2", "", ""]), "a: 2\n");
    const tmpAssets = join(home, "assets.yaml");
    writeFileSync(tmpAssets, "version: 1\nproviders:\n  - id: codex\n    status: ok\n", "utf8");
    const lines = splitLines(readFileSync(tmpAssets, "utf8"));
    const next = editProviderLines(lines, "codex", { status: "low" }, NOW);
    assert.equal(finalizeAssetsText(lines, next)?.includes("status: low"), true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
