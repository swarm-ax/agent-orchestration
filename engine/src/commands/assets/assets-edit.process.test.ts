// Suite 1 differential tests for K2b assets.yaml line-editing primitives against Python.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { deferralReason } from "../shared/result.ts";
import {
  admitAssetsText,
  editProviderLines,
  finalizeAssetsText,
  formatYamlField,
  prepareAssetsLines,
  providersSpan,
  pyJsonDumps,
  topSectionSpan,
  updateTopUpdated,
  writeApprovalLists,
  yamlScalar,
} from "./entry.ts";
import type { ProviderFields, YamlFieldValue, YamlScalarInput } from "./entry.ts";

const SEED = 0x0618_a2b1;
const SEED_LABEL = `seed=0x${SEED.toString(16)}`;
const REPO_ROOT = new URL("../../../../", import.meta.url);

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b_79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

const pick = <T>(rng: () => number, items: readonly T[]): T =>
  items[Math.floor(rng() * items.length)]!;
const chance = (rng: () => number, p: number): boolean => rng() < p;

const PYTHON_ORACLE = String.raw`
import datetime, json, os, sys, tempfile
sys.path.insert(0, "skills/agent-orchestration/scripts")
import orch
import orch_assets_edit

req = json.load(sys.stdin)
out = {
    "updated": [],
    "provider": [],
    "approvals": [],
    "sections": [],
    "scalars": [],
    "fields": [],
    "layoutErrors": [],
}

for case in req["updated"]:
    lines = list(case["lines"])
    orch_assets_edit._update_top_updated(orch, lines, case["nowIso"])
    out["updated"].append(lines)

for case in req["provider"]:
    with tempfile.NamedTemporaryFile("w", encoding="utf-8", suffix=".yaml", delete=False) as fh:
        path = fh.name
        if case["rawText"] is not None:
            fh.write(case["rawText"])
    try:
        if case["rawText"] is None:
            os.unlink(path)
        now = datetime.datetime.fromisoformat(case["nowIso"])
        orch_assets_edit.edit_provider(
            orch, path, case["pid"], case["fields"], now=now, clear_keys=tuple(case["clearKeys"])
        )
        with open(path, encoding="utf-8") as fh:
            out["provider"].append({"ok": True, "text": fh.read()})
    except Exception as exc:
        out["provider"].append({"ok": False, "err": type(exc).__name__, "msg": str(exc)})
    finally:
        for p in (path, path + ".lock"):
            if os.path.exists(p):
                os.unlink(p)

for case in req["approvals"]:
    lines = list(case["lines"])
    orch_assets_edit._write_approval_lists(orch, lines, case["updates"])
    out["approvals"].append(lines)

for case in req["sections"]:
    ps, pe = orch_assets_edit._providers_span(case["lines"])
    ts, te = orch_assets_edit._top_section_span(case["lines"], case["key"])
    out["sections"].append({"providers": [ps, pe], "top": [ts, te]})

for v in req["scalars"]:
    out["scalars"].append(orch_assets_edit._yaml_scalar(v))

for case in req["fields"]:
    out["fields"].append(orch_assets_edit._format_yaml_field(case["ind"], case["key"], case["val"]))

for case in req["layoutErrors"]:
    with tempfile.NamedTemporaryFile("w", encoding="utf-8", suffix=".yaml", delete=False) as fh:
        path = fh.name
        fh.write(case["rawText"])
    try:
        now = datetime.datetime.fromisoformat(case["nowIso"])
        orch_assets_edit.edit_provider(orch, path, case["pid"], {"status": "ok"}, now=now)
        out["layoutErrors"].append({"ok": True})
    except Exception as exc:
        out["layoutErrors"].append({"ok": False, "err": type(exc).__name__})
    finally:
        for p in (path, path + ".lock"):
            if os.path.exists(p):
                os.unlink(p)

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

interface LayoutErrorCase {
  label: string;
  rawText: string;
  pid: string;
  nowIso: string;
}

interface OracleOutput {
  updated: string[][];
  provider: ({ ok: true; text: string } | { ok: false; err: string; msg: string })[];
  approvals: string[][];
  sections: { providers: [number | null, number | null]; top: [number | null, number | null] }[];
  scalars: string[];
  fields: string[][];
  layoutErrors: ({ ok: true } | { ok: false; err: string })[];
}

const PROVIDERS = ["codex", "claude", "gemini", "cursor", "pool-a", "team_b"] as const;
const STATUSES = ["ok", "low", "exhausted"] as const;
const NON_ASCII = ["café", "日本語", "naïve", "€12", "reset → soon", "note — ok", "alpha·beta"];
const COMMENTS = [
  "",
  " # keep comment",
  "  # inline café",
  " # status note here",
  "   ",
  " # a: b # c",
];
const UNKNOWN_KEYS = ["custom_flag", "owner_note", "region", "tier_hint", "x_meta"];

function makeProviderBlock(rng: () => number, pid: string, indent = 2): string[] {
  const pad = " ".repeat(indent);
  const sub = " ".repeat(indent + 2);
  const idComment = chance(rng, 0.35) ? pick(rng, COMMENTS) : "";
  const lines = [`${pad}- id: ${pid}${idComment}`];
  if (chance(rng, 0.25)) lines.push(`${sub}# comment inside ${pid}`);
  if (chance(rng, 0.8)) lines.push(`${sub}status: ${pick(rng, STATUSES)}${pick(rng, COMMENTS)}`);
  if (chance(rng, 0.5)) {
    const val = chance(rng, 0.5)
      ? `"${pick(rng, NON_ASCII)}"`
      : "2026-12-26T00:00:00+00:00";
    lines.push(`${sub}status_note: ${val}${pick(rng, COMMENTS)}`);
  }
  if (chance(rng, 0.45)) lines.push(`${sub}exhausted_until: 2026-12-26T01:02:03+00:00`);
  if (chance(rng, 0.4)) lines.push(`${sub}unparsed: true`);
  if (chance(rng, 0.4)) lines.push(`${sub}aliases: [${pid}-alt, ${pid}-2]`);
  if (chance(rng, 0.5)) {
    const uk = pick(rng, UNKNOWN_KEYS);
    if (chance(rng, 0.5)) {
      lines.push(`${sub}${uk}: ${pick(rng, ["alpha", "123", `"${pick(rng, NON_ASCII)}"`])}`);
    } else {
      lines.push(`${sub}${uk}:`);
      lines.push(`${sub}  nested_a: 1`);
      lines.push(`${sub}  # nested comment`);
      lines.push(`${sub}  nested_b: [${pick(rng, ["x", "y"])}, "z"]`);
    }
  }
  if (chance(rng, 0.4)) {
    lines.push(`${sub}groups:`);
    lines.push(`${sub}  - name: default`);
    lines.push(`${sub}    models: [m1, m2]`);
    if (chance(rng, 0.5)) lines.push(`${sub}    status: ${pick(rng, STATUSES)}`);
    if (chance(rng, 0.5)) lines.push(`${sub}    exhausted_models: {"m1": 2026-12-26T02:00:00+00:00}`);
  }
  if (chance(rng, 0.4)) lines.push("");
  return lines;
}

function generateUpdatedCases(rng: () => number): UpdatedCase[] {
  const cases: UpdatedCase[] = [];
  for (let i = 0; i < 60; i++) {
    const lines: string[] = [];
    if (chance(rng, 0.35)) lines.push("# leading header comment");
    if (chance(rng, 0.7)) lines.push(`version: ${pick(rng, [1, 2])}${pick(rng, COMMENTS)}`);
    const mode = i % 5;
    if (mode === 0) {
      lines.push(`updated: 2026-12-20T00:00:00+00:00${pick(rng, COMMENTS)}`);
    } else if (mode === 1) {
      lines.push(`updated:2026-12-20T00:00:00+00:00${pick(rng, COMMENTS)}`);
    } else if (mode === 2) {
      lines.push(`updated:   ${pick(rng, COMMENTS)}`);
    } else if (mode === 3) {
      lines.push("providers:");
      lines.push("  - id: codex");
    }
    if (chance(rng, 0.5)) lines.push("providers:");
    if (chance(rng, 0.3)) lines.push(`updated: 2026-12-19T00:00:00+00:00`);
    const sec = String(i % 60).padStart(2, "0");
    cases.push({ label: `updated#${i}`, lines, nowIso: `2026-12-25T10:11:${sec}+00:00` });
  }
  return cases;
}

function generateProviderFields(rng: () => number): {
  fields: Record<string, YamlFieldValue>;
  clearKeys: string[];
} {
  const fields: Record<string, YamlFieldValue> = {};
  const clearKeys: string[] = [];
  fields.status = pick(rng, STATUSES);
  if (chance(rng, 0.55)) {
    const notes = [
      "ok",
      `wait for "${pick(rng, NON_ASCII)}"`,
      "true",
      "null",
      "~",
      "",
      "rate: limit, retry #1",
      pick(rng, NON_ASCII),
    ];
    fields.status_note = pick(rng, notes);
  }
  if (chance(rng, 0.35)) fields.exhausted_until = "2026-12-27T12:00:00+00:00";
  if (chance(rng, 0.25)) fields.exhausted_until = null;
  if (chance(rng, 0.25)) fields.unparsed = chance(rng, 0.5);
  if (chance(rng, 0.25)) fields.retry_count = Math.floor(rng() * 10);
  if (chance(rng, 0.2)) fields.tags = chance(rng, 0.3) ? [] : ["alpha", "true", `k "${pick(rng, NON_ASCII)}"`];
  if (chance(rng, 0.45)) {
    fields.groups = [
      {
        name: "g1",
        models: ["m-1", "a b", "true", ""],
        policy: pick(rng, ["normal", "preserve"]),
        exhausted_models: chance(rng, 0.5)
          ? { 'm"1': "2026-12-27T01:00:00+00:00", m2: null }
          : {},
        windows: chance(rng, 0.5)
          ? [
              { label: "5h", used_pct: 42.5, resets_at: "2026-12-25T15:00:00+00:00" },
              { label: `7d ${pick(rng, NON_ASCII)}`, used_pct: 0, note: null },
            ]
          : [],
        flag: chance(rng, 0.5),
      },
      {
        name: "g2",
        models: [],
        status: pick(rng, STATUSES),
        skipped: null,
      },
    ];
  }
  if (chance(rng, 0.35)) clearKeys.push("exhausted_until");
  if (chance(rng, 0.35)) clearKeys.push("status_note");
  if (chance(rng, 0.25)) clearKeys.push("unparsed");
  if (chance(rng, 0.2)) clearKeys.push("nonexistent_key");
  return { fields, clearKeys };
}

function generateProviderCases(rng: () => number): ProviderCase[] {
  const cases: ProviderCase[] = [];
  for (let i = 0; i < 160; i++) {
    const sec = String(i % 60).padStart(2, "0");
    const min = String(Math.floor(i / 60)).padStart(2, "0");
    const nowIso = `2026-12-25T12:${min}:${sec}+00:00`;
    const { fields, clearKeys } = generateProviderFields(rng);
    let rawText: string | null = "";
    let pid: string = pick(rng, PROVIDERS);

    if (i < 5) {
      rawText = null;
    } else if (i < 10) {
      rawText = "";
    } else if (i < 20) {
      rawText = [
        "# no providers section",
        "version: 1",
        "preferences:",
        "  pay_per_use: never",
        ...(chance(rng, 0.5) ? ["", ""] : []),
      ].join("\n") + "\n";
    } else {
      const count = 1 + Math.floor(rng() * 3);
      const chosen = new Set<string>();
      while (chosen.size < count) chosen.add(pick(rng, PROVIDERS));
      const ids = [...chosen];
      const indent = chance(rng, 0.2) ? 4 : 2;
      const lines: string[] = [];
      if (chance(rng, 0.4)) lines.push("# file comment " + pick(rng, NON_ASCII));
      if (chance(rng, 0.85)) lines.push(`version: 1${chance(rng, 0.3) ? pick(rng, COMMENTS) : ""}`);
      if (chance(rng, 0.8)) {
        lines.push(`updated: 2026-12-24T00:00:00+00:00${chance(rng, 0.4) ? pick(rng, COMMENTS) : ""}`);
      }
      if (chance(rng, 0.3)) {
        lines.push("preferences:", "  below_tier: stage");
      }
      lines.push(`providers:${chance(rng, 0.35) ? pick(rng, COMMENTS) : ""}`);
      if (chance(rng, 0.25)) lines.push("# section comment");
      for (const id of ids) lines.push(...makeProviderBlock(rng, id, indent));
      if (chance(rng, 0.35)) {
        lines.push("# trailing comment before followups");
        lines.push("followups:", "  - id: f1", "    kind: resume");
      }
      if (chance(rng, 0.4)) lines.push("", "");
      rawText = lines.join("\n") + "\n";
      if (chance(rng, 0.2)) pid = ids[0]!.toUpperCase();
      else if (chance(rng, 0.15)) pid = `${ids[0]!}-alt`;
      else if (chance(rng, 0.25)) pid = "new-pool-" + String(i);
      else pid = ids[Math.floor(rng() * ids.length)]!;
    }
    cases.push({ label: `provider#${i}(${pid})`, rawText, pid, fields, clearKeys, nowIso });
  }
  return cases;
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

function generateApprovalCases(rng: () => number): ApprovalCase[] {
  const cases: ApprovalCase[] = [];
  for (let i = 0; i < 100; i++) {
    const keyA = "approved_fast";
    const keyB = "approved_emergency";
    const updates: Record<string, unknown[]> = {};
    if (chance(rng, 0.8)) {
      updates[keyA] = chance(rng, 0.25)
        ? []
        : Array.from({ length: 1 + Math.floor(rng() * 2) }, () => generateApprovalEntry(rng));
    }
    if (Object.keys(updates).length === 0 || chance(rng, 0.5)) {
      updates[keyB] = chance(rng, 0.3)
        ? []
        : Array.from({ length: 1 + Math.floor(rng() * 2) }, () => generateApprovalEntry(rng));
    }

    if (i < 30) {
      const comment = chance(rng, 0.5) ? pick(rng, COMMENTS) : "";
      const sibling = chance(rng, 0.5)
        ? 'below_tier: "stage", '
        : "'pay_per_use': never, ";
      const line = `preferences: {${sibling}${keyA}: [], "${keyB}": [{"old": 1}]}${comment}`;
      cases.push({
        label: `approvals-inline#${i}`,
        lines: ["version: 1", line, "providers:"],
        updates,
      });
    } else {
      const indent = chance(rng, 0.3) ? 4 : 2;
      const pad = " ".repeat(indent);
      const itemPad = " ".repeat(indent + 2);
      const lines = [
        "version: 1",
        `preferences:${chance(rng, 0.4) ? pick(rng, COMMENTS) : ""}`,
      ];
      if (chance(rng, 0.3)) lines.push(`${pad}# comment before children`);
      lines.push(`${pad}pay_per_use: never${chance(rng, 0.4) ? pick(rng, COMMENTS) : ""}`);
      lines.push(`${pad}${keyA}:${chance(rng, 0.4) ? pick(rng, COMMENTS) : ""}`);
      if (chance(rng, 0.6)) {
        lines.push(`${itemPad}- {"old": "entry", "note": "${pick(rng, NON_ASCII)}"}`);
        if (chance(rng, 0.4)) lines.push("");
        if (chance(rng, 0.3)) lines.push(`${itemPad}# inside list comment`);
      } else {
        lines[lines.length - 1] = `${pad}${keyA}: []${chance(rng, 0.4) ? pick(rng, COMMENTS) : ""}`;
      }
      lines.push(`${pad}${keyB}:${chance(rng, 0.4) ? pick(rng, COMMENTS) : ""}`);
      lines.push(`${itemPad}- {"provider": "codex"}`);
      if (chance(rng, 0.4)) lines.push(`${pad}# comment between siblings`);
      if (chance(rng, 0.5)) lines.push(`${pad}below_tier: stage`);
      if (chance(rng, 0.5)) lines.push("providers:", "  - id: codex");
      cases.push({ label: `approvals-block#${i}`, lines, updates });
    }
  }
  return cases;
}

function generateSectionCases(): SectionCase[] {
  return [
    { label: "empty", lines: [], key: "followups" },
    {
      label: "with-trailing-comment",
      lines: [
        "version: 1",
        "providers: # list",
        "  - id: codex",
        "",
        "# tail comment",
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
    {
      label: "tab-stops-section",
      lines: ["providers:", "  - id: a", "\tbad: 1"],
      key: "providers",
    },
    {
      label: "missing",
      lines: ["version: 1", "followups: [a]"],
      key: "followups",
    },
  ];
}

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

const LAYOUT_ERROR_CASES: LayoutErrorCase[] = [
  {
    label: "providers-null",
    rawText: "version: 1\nproviders: null\n",
    pid: "codex",
    nowIso: "2026-12-25T00:00:00+00:00",
  },
  {
    label: "providers-scalar",
    rawText: "version: 1\nproviders: bad\n",
    pid: "codex",
    nowIso: "2026-12-25T00:00:00+00:00",
  },
  {
    label: "quoted-id",
    rawText: 'version: 1\nproviders:\n  - id: "codex"\n    status: ok\n',
    pid: "codex",
    nowIso: "2026-12-25T00:00:00+00:00",
  },
  {
    label: "flow-provider-entry",
    rawText: "version: 1\nproviders:\n  - {id: codex, status: ok}\n",
    pid: "codex",
    nowIso: "2026-12-25T00:00:00+00:00",
  },
];

const DEFER_TEXT_CASES: readonly [label: string, text: string][] = [
  ["bom-start", "\ufeffversion: 1\nproviders:\n"],
  ["bom-mid", "version: 1\n# \ufeff\nproviders:\n"],
  ["crlf", "version: 1\r\nproviders:\r\n"],
  ["lone-cr", "version: 1\rproviders:\n"],
  ["ctrl-vt", "version: 1\x0b\nproviders:\n"],
  ["ctrl-ff", "version: 1\x0c\nproviders:\n"],
  ["ctrl-1c", "version: 1\x1c\nproviders:\n"],
  ["ctrl-1d", "version: 1\x1d\nproviders:\n"],
  ["ctrl-1e", "version: 1\x1e\nproviders:\n"],
  ["nel-85", "version: 1\x85\nproviders:\n"],
  ["ls-2028", "version: 1\u2028\nproviders:\n"],
  ["ps-2029", "version: 1\u2029\nproviders:\n"],
  ["anchor-flow", "version: 1\nproviders:\n  - id: codex\n    tags: &a [1]\n"],
  ["alias-scalar", "version: 1\nproviders:\n  - id: codex\n    tags: *a\n"],
  ["tag-flow", "version: 1\nproviders:\n  - id: codex\n    tags: !custom [1]\n"],
  ["anchor-scalar", "version: 1\nproviders:\n  - id: codex\n    note: &n hello\n"],
  ["anchor-in-flow", "version: 1\nproviders:\n  - id: codex\n    tags: [&n 1]\n"],
  ["block-scalar-pipe", "version: 1\nproviders:\n  - id: codex\n    note: |\n      hi\n"],
  ["block-scalar-fold", "version: 1\nproviders:\n  - id: codex\n    note: >\n      hi\n"],
  ["providers-flow-empty", "version: 1\nproviders: []\n"],
  ["providers-flow-list", "version: 1\nproviders: [{id: codex, status: ok}]\n"],
  ["providers-flow-map", "version: 1\nproviders: {}\n"],
  ["providers-flow-multi", "version: 1\nproviders: [\n  {id: codex}\n]\n"],
  ["followups-flow-multi", "version: 1\nproviders:\nfollowups: [\n  {id: f1}\n]\n"],
  ["followups-flow-map-multi", "version: 1\nproviders:\nfollowups: {\n  a: 1\n}\n"],
  ["harnesses-overlay", "version: 1\nharnesses:\n  claude:\n    policy: normal\nproviders:\n"],
  ["top-level-list", "- id: codex\n"],
  ["duplicate-ids", "version: 1\nproviders:\n  - id: codex\n  - id: Codex\n"],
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

function captureDefer(fn: () => unknown): string | undefined {
  try {
    fn();
    return undefined;
  } catch (err) {
    return deferralReason(err) ?? `non-defer:${err instanceof Error ? err.message : String(err)}`;
  }
}

await test(`Suite 1 differential parity (${SEED_LABEL})`, () => {
  const rng = mulberry32(SEED);
  const updated = generateUpdatedCases(rng);
  const provider = generateProviderCases(rng);
  const approvals = generateApprovalCases(rng);
  const sections = generateSectionCases();
  const baseTemp = process.env.TMPDIR || tmpdir();
  const home = mkdtempSync(join(baseTemp, "ao-k2b-suite1-"));

  try {
    const oracle = runPython(
      {
        updated,
        provider,
        approvals,
        sections,
        scalars: SCALAR_INPUTS,
        fields: FIELD_CASES,
        layoutErrors: LAYOUT_ERROR_CASES,
      },
      home,
    );

    const totalCases =
      updated.length +
      provider.length +
      approvals.length +
      sections.length +
      SCALAR_INPUTS.length +
      FIELD_CASES.length +
      LAYOUT_ERROR_CASES.length +
      DEFER_TEXT_CASES.length;
    assert.ok(totalCases >= 300, `${SEED_LABEL}: expected >= 300 cases, got ${totalCases}`);

    for (const [i, c] of updated.entries()) {
      assert.deepEqual(
        updateTopUpdated(c.lines, c.nowIso),
        oracle.updated[i],
        `${SEED_LABEL}: ${c.label}`,
      );
    }

    for (const [i, c] of provider.entries()) {
      const py = oracle.provider[i]!;
      assert.equal(py.ok, true, `${SEED_LABEL}: python failed ${c.label}: ${py.ok ? "" : py.msg}`);
      const original = prepareAssetsLines(c.rawText ?? undefined, c.nowIso);
      const rawOriginal = c.rawText === null ? [] : c.rawText.split("\n").slice(0, c.rawText.endsWith("\n") ? -1 : undefined);
      const edited = editProviderLines(original, c.pid, c.fields as ProviderFields, c.nowIso, c.clearKeys);
      const out = finalizeAssetsText(rawOriginal, edited);
      const expected = py.text;
      if (out === undefined) {
        assert.equal(c.rawText, expected, `${SEED_LABEL}: ${c.label} (no-op mismatch)`);
      } else {
        assert.equal(out, expected, `${SEED_LABEL}: ${c.label}`);
      }
    }

    for (const [i, c] of approvals.entries()) {
      assert.deepEqual(
        writeApprovalLists(c.lines, c.updates),
        oracle.approvals[i],
        `${SEED_LABEL}: ${c.label}`,
      );
    }

    for (const [i, c] of sections.entries()) {
      assert.deepEqual(providersSpan(c.lines), oracle.sections[i]!.providers, `${SEED_LABEL}: ${c.label} providers`);
      assert.deepEqual(topSectionSpan(c.lines, c.key), oracle.sections[i]!.top, `${SEED_LABEL}: ${c.label} top`);
    }

    for (const [i, v] of SCALAR_INPUTS.entries()) {
      assert.equal(yamlScalar(v), oracle.scalars[i], `${SEED_LABEL}: scalar#${i}`);
    }

    for (const [i, c] of FIELD_CASES.entries()) {
      assert.deepEqual(
        formatYamlField(c.ind, c.key, c.val),
        oracle.fields[i],
        `${SEED_LABEL}: ${c.label}`,
      );
    }

    for (const [i, c] of LAYOUT_ERROR_CASES.entries()) {
      const py = oracle.layoutErrors[i]!;
      assert.equal(py.ok, false, `${SEED_LABEL}: expected Python error for ${c.label}`);
      assert.equal(py.err, "_AssetsProviderLayoutError", `${SEED_LABEL}: ${c.label} python error type`);
      const reason = captureDefer(() =>
        editProviderLines(c.rawText.split("\n").slice(0, -1), c.pid, { status: "ok" }, c.nowIso),
      );
      assert.ok(
        reason !== undefined && !reason.startsWith("non-defer:"),
        `${SEED_LABEL}: ${c.label} expected defer, got ${String(reason)}`,
      );
    }

    for (const [label, text] of DEFER_TEXT_CASES) {
      const reason = captureDefer(() => admitAssetsText(text));
      assert.ok(
        reason !== undefined && !reason.startsWith("non-defer:"),
        `${SEED_LABEL}: defer ${label} expected defer, got ${String(reason)}`,
      );
    }

    // Verify finalizeAssetsText collapses trailing blank lines and returns undefined on no-op.
    assert.equal(finalizeAssetsText(["a: 1"], ["a: 1"]), undefined);
    assert.equal(finalizeAssetsText(["a: 1"], ["a: 2", "", ""]), "a: 2\n");
    // Verify pyJsonDumps matches Python json.dumps(..., ensure_ascii=False).
    assert.equal(
      pyJsonDumps({ a: 1, b: [true, false, null, "café \"\\\n\t\x01"] }),
      '{"a": 1, "b": [true, false, null, "café \\"\\\\\\n\\t\\u0001"]}',
    );
    // Ensure a real temp HOME file round-trip never escapes temp dir.
    const tmpAssets = join(home, "assets.yaml");
    writeFileSync(tmpAssets, "version: 1\nproviders:\n  - id: codex\n    status: ok\n", "utf8");
    const lines = readFileSync(tmpAssets, "utf8").split("\n").slice(0, -1);
    const next = editProviderLines(lines, "codex", { status: "low" }, "2026-12-25T00:00:00+00:00");
    assert.equal(finalizeAssetsText(lines, next)?.includes("status: low"), true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
