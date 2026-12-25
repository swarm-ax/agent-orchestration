// Suite 1 differential tests (#618 K2c): byte-for-byte parity with Python's _edit_followups.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import type { YamlMap, YamlValue } from "../../core/yaml.ts";
import { editFollowups } from "./followups-edit.ts";

const repoRoot = new URL("../../../../", import.meta.url);
const SEED = 618_203;
const NOW_ISO = "2026-12-25T10:20:30+00:00";

function makeRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Op =
  | { type: "noop" }
  | { type: "add"; item: Record<string, string | boolean | number | null | string[]> }
  | { type: "done"; index: number }
  | { type: "rekey"; index: number; ref: string }
  | { type: "expire"; indices: number[] }
  | { type: "restore"; items: Record<string, string | boolean | null>[] }
  | { type: "seen_at"; stamp: string }
  | { type: "clear" };

type Case = {
  id: string;
  text: string;
  nowIso: string;
  ops: Op[];
  expectKind?: "ok" | "error" | "defer";
  expectReason?: string;
};

function toYamlValue(value: unknown): YamlValue {
  if (value === null || typeof value === "boolean" || typeof value === "number") return value;
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(toYamlValue);
  if (typeof value === "object") {
    const map: YamlMap = new Map();
    for (const [k, v] of Object.entries(value)) map.set(k, toYamlValue(v));
    return map;
  }
  return null;
}

function applyOp(followups: YamlValue[], op: Op, nowIso: string): void {
  if (op.type === "noop") return;
  if (op.type === "clear") {
    followups.length = 0;
    return;
  }
  if (op.type === "add") {
    const item = toYamlValue(op.item) as YamlMap;
    if (!item.has("recorded_at")) item.set("recorded_at", nowIso);
    const kind = item.get("kind");
    const ref = item.get("ref");
    const needs = kind === "resume" ? null : item.get("needs");
    const idx = followups.findIndex(
      (entry) =>
        entry instanceof Map &&
        entry.get("kind") === kind &&
        entry.get("ref") === ref &&
        (entry.get("kind") === "resume" ? null : entry.get("needs")) === needs,
    );
    if (idx >= 0) followups[idx] = item;
    else followups.push(item);
    return;
  }
  if (op.type === "done") {
    if (op.index >= 0 && op.index < followups.length) followups.splice(op.index, 1);
    return;
  }
  if (op.type === "rekey") {
    const target = followups[op.index];
    if (target instanceof Map) {
      const moved = new Map(target);
      moved.set("ref", op.ref);
      followups[op.index] = moved;
    }
    return;
  }
  if (op.type === "expire") {
    const drop = new Set(op.indices);
    const kept = followups.filter((_, index) => !drop.has(index));
    followups.splice(0, followups.length, ...kept);
    return;
  }
  if (op.type === "restore") {
    for (const raw of op.items) {
      const item = toYamlValue(raw) as YamlMap;
      item.set("recorded_at", nowIso);
      item.delete("seen_at");
      followups.push(item);
    }
    return;
  }
  for (let i = 0; i < followups.length; i++) {
    const entry = followups[i];
    if (
      entry instanceof Map &&
      !entry.has("recorded_at") &&
      !entry.has("after") &&
      !entry.has("seen_at")
    ) {
      const stamped = new Map(entry);
      stamped.set("seen_at", op.stamp);
      followups[i] = stamped;
    }
  }
}

const pyScript = String.raw`
import datetime, json, os, sys, tempfile
sys.path.insert(0, "skills/agent-orchestration/scripts")
import orch
import orch_followups

def fu_key(entry):
    return (entry.get("kind"), entry.get("ref"), None if entry.get("kind") == "resume" else entry.get("needs"))

def apply_op(followups, op, now_iso):
    kind = op["type"]
    if kind == "noop":
        return
    if kind == "clear":
        followups.clear()
        return
    if kind == "add":
        item = dict(op["item"])
        item.setdefault("recorded_at", now_iso)
        key = fu_key(item)
        for i, existing in enumerate(followups):
            if isinstance(existing, dict) and fu_key(existing) == key:
                followups[i] = item
                return
        followups.append(item)
        return
    if kind == "done":
        idx = op["index"]
        if 0 <= idx < len(followups):
            followups.pop(idx)
        return
    if kind == "rekey":
        idx = op["index"]
        if 0 <= idx < len(followups) and isinstance(followups[idx], dict):
            followups[idx] = dict(followups[idx], ref=op["ref"])
        return
    if kind == "expire":
        drop = set(op["indices"])
        followups[:] = [entry for i, entry in enumerate(followups) if i not in drop]
        return
    if kind == "restore":
        for raw in op["items"]:
            item = dict(raw)
            item["recorded_at"] = now_iso
            item.pop("seen_at", None)
            followups.append(item)
        return
    if kind == "seen_at":
        for i, entry in enumerate(followups):
            if isinstance(entry, dict) and not any(k in entry for k in ("recorded_at", "after", "seen_at")):
                followups[i] = {**entry, "seen_at": op["stamp"]}

payload = json.load(sys.stdin)
results = []
with tempfile.TemporaryDirectory(dir=payload["tmp"]) as d:
    for i, case in enumerate(payload["cases"]):
        path = os.path.join(d, f"assets-{i}.yaml")
        with open(path, "w", encoding="utf-8", newline="") as fh:
            fh.write(case["text"])
        now = datetime.datetime.fromisoformat(case["nowIso"])
        try:
            with orch_followups._edit_followups(orch, path, now) as (_, followups):
                for op in case["ops"]:
                    apply_op(followups, op, case["nowIso"])
            with open(path, encoding="utf-8", newline="") as fh:
                after = fh.read()
            results.append({"status": "ok", "changed": after != case["text"], "text": after})
        except orch_followups._FollowupEditError as exc:
            results.append({"status": "error", "message": str(exc)})
        except orch._assets._AssetsChoiceError as exc:
            results.append({"status": "error", "message": exc.args[1][0].split(": ", 1)[1]})
        except Exception as exc:
            results.append({"status": "exc", "type": type(exc).__name__, "message": str(exc)})
print(json.dumps(results))
`;

type PyResult =
  | { status: "ok"; changed: boolean; text: string }
  | { status: "error"; message: string }
  | { status: "exc"; type: string; message: string };

function runPythonCases(cases: Case[]): PyResult[] {
  const home = mkdtempSync(join(tmpdir(), "ao-k2c-home-"));
  try {
    const res = spawnSync("python3", ["-c", pyScript], {
      cwd: repoRoot,
      encoding: "utf8",
      env: { ...process.env, HOME: home, PYTHONIOENCODING: "utf-8" },
      input: JSON.stringify({ tmp: home, cases }),
      maxBuffer: 64 * 1024 * 1024,
    });
    assert.equal(res.status, 0, `python oracle failed (seed=${SEED}): ${res.stderr}`);
    return JSON.parse(res.stdout) as PyResult[];
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

const FU_REFS = [
  "pr-123",
  "org/repo#42",
  "current-task",
  "issue: #77",
  'task "quoted"',
  "café-review",
  "日本語-item",
  "item with spaces",
] as const;
const FU_NEEDS = ["any", "!claude/t2", "ui-ux-review", "provider:openai/gpt-5", "family:other"];
const FU_KINDS = ["resume", "ui-review", "preferred-review"];
const FU_STAMPS = ["2026-12-01T00:00:00+00:00", "2026-12-20T12:34:56+00:00"];
const FU_HEADINGS = [
  "followups:",
  "followups:  # section note",
  "followups: []",
  "followups: [] # empty note",
  "followups:   # trailing   ",
];
const FU_HEADERS = [
  "version: 1\nupdated: 2026-12-01T00:00:00+00:00\nproviders:\n  - id: openai\n    status: ok\n",
  "version: 1\nupdated: 2026-12-01T00:00:00+00:00  # keep comment\nproviders:\n  - id: alpha\n",
  "version: 1\nproviders:\n  - id: beta\n",
  "version: 1\nupdated: 2026-12-01T00:00:00+00:00\n",
  "providers: [] # inline\n",
  "",
  'version: 1\nupdated: 2026-12-01T00:00:00+00:00\npreferences:\n  low_threshold: 70\nproviders:\n  - id: gamma\n    note: "café"\n',
  "# top comment\nversion: 1\nupdated: 2026-12-01T00:00:00+00:00\nproviders:\n  - id: delta\n",
];

function formatRef(ref: string): string {
  const quote =
    ref.includes(" ") ||
    ref.includes("#") ||
    ref.includes('"') ||
    ref.includes("é") ||
    ref.includes("日");
  return quote ? JSON.stringify(ref) : ref;
}

function renderEntry(rng: () => number, index: number): string {
  const pick = <T>(items: readonly T[]): T => items[Math.floor(rng() * items.length)] as T;
  const k = pick(FU_KINDS);
  const r = pick(FU_REFS);
  const n = pick(FU_NEEDS);
  if (rng() < 0.2) {
    const flowC = rng() < 0.6 ? " # flow note" : "";
    return `  - {kind: ${k}, ref: ${JSON.stringify(r)}, needs: ${JSON.stringify(n)}}${flowC}`;
  }
  const lines = [
    `  - kind: ${k}${rng() < 0.45 ? "  # entry comment" : ""}`,
    `    ref: ${formatRef(r)}${rng() < 0.4 ? " # ref note" : ""}`,
    `    needs: ${n.startsWith("!") ? JSON.stringify(n) : n}${rng() < 0.35 ? "  # needs note" : ""}`,
  ];
  const extras: [number, () => string][] = [
    [0.6, () => `    recorded_at: ${pick(FU_STAMPS)}${rng() < 0.3 ? " # stamp" : ""}`],
    [0.3, () => `    after: ${pick(FU_STAMPS)}`],
    [0.25, () => `    on_recovery: ${rng() < 0.5 ? "true" : "false"}`],
    [0.2, () => `    fail_on_low: ${rng() < 0.5 ? "true" : "false"}`],
    [0.2, () => `    thread: thread-${index}`],
    [0.15, () => `    tags: [alpha, "beta gamma"]`],
    [0.12, () => `    meta: {"a": 1, "b": "café"}`],
    [0.12, () => `    count: ${Math.floor(rng() * 10)}`],
    [0.12, () => `    ratio: 3.5`],
  ];
  for (const [prob, line] of extras) if (rng() < prob) lines.push(line());
  return lines.join("\n");
}

function buildSection(rng: () => number, header: string): { body: string; entryCount: number } {
  if (header === "" || rng() >= 0.8) {
    return {
      body: header !== "" && rng() < 0.1 ? header.slice(0, -1) : header,
      entryCount: 0,
    };
  }
  const heading = FU_HEADINGS[Math.floor(rng() * FU_HEADINGS.length)] as string;
  const secLines: string[] = [heading];
  let entryCount = 0;
  if (!heading.includes("[]")) {
    if (rng() < 0.45) secLines.push("  # standing note");
    if (rng() < 0.2) secLines.push("# unindented note inside followups");
    entryCount = Math.floor(rng() * 4);
    for (let e = 0; e < entryCount; e++) {
      secLines.push(renderEntry(rng, e));
      if (rng() < 0.2) secLines.push("  # mid note");
    }
  }
  if (rng() < 0.25) secLines.push("");
  if (rng() < 0.25) secLines.push("# trailing top comment");
  let body = header + secLines.join("\n") + (rng() < 0.1 ? "" : "\n");
  if (rng() < 0.25) body += "harnesses:\n  claude: {}\n";
  return { body, entryCount };
}

function buildAddOp(rng: () => number, opIndex: number): Op {
  const pick = <T>(items: readonly T[]): T => items[Math.floor(rng() * items.length)] as T;
  const item: Record<string, string | boolean | number | null | string[]> = {
    kind: pick(FU_KINDS),
    ref: pick(FU_REFS),
    needs: pick(FU_NEEDS),
  };
  if (rng() < 0.4) item.after = pick(FU_STAMPS);
  if (rng() < 0.3) item.on_recovery = rng() < 0.5;
  if (rng() < 0.2) item.fail_on_low = true;
  if (rng() < 0.2) item.thread = `thr-${opIndex}`;
  if (rng() < 0.15) item.note = null;
  if (rng() < 0.15) item.tags = ["x", "y z"];
  return { type: "add", item };
}

function buildOp(rng: () => number, entryCount: number, opIndex: number): Op {
  const pick = <T>(items: readonly T[]): T => items[Math.floor(rng() * items.length)] as T;
  const roll = rng();
  if (roll < 0.22) return buildAddOp(rng, opIndex);
  const idx = entryCount > 0 ? Math.floor(rng() * entryCount) : 0;
  if (roll < 0.4) return { type: "done", index: idx };
  if (roll < 0.56) return { type: "rekey", index: idx, ref: pick(FU_REFS) };
  if (roll < 0.68) {
    const indices = Array.from({ length: entryCount }, (_, i) => i).filter(() => rng() < 0.5);
    return { type: "expire", indices };
  }
  if (roll < 0.8) {
    return {
      type: "restore",
      items: [
        {
          kind: pick(FU_KINDS),
          ref: pick(FU_REFS),
          needs: pick(FU_NEEDS),
          seen_at: "2026-11-01T00:00:00+00:00",
        },
      ],
    };
  }
  if (roll < 0.9) return { type: "seen_at", stamp: NOW_ISO };
  return roll < 0.96 ? { type: "clear" } : { type: "noop" };
}

function generateSeededCases(count: number): Case[] {
  const rng = makeRng(SEED);
  const cases: Case[] = [];
  for (let i = 0; i < count; i++) {
    const header = FU_HEADERS[Math.floor(rng() * FU_HEADERS.length)] as string;
    const { body, entryCount } = buildSection(rng, header);
    const opCount = 1 + Math.floor(rng() * 3);
    const ops = Array.from({ length: opCount }, (_, o) => buildOp(rng, entryCount, o));
    cases.push({ id: `seeded-${i}`, text: body, nowIso: NOW_ISO, ops });
  }
  return cases;
}

const explicitCases: Case[] = [
  {
    id: "empty-file-noop",
    text: "",
    nowIso: NOW_ISO,
    ops: [{ type: "noop" }],
  },
  {
    id: "missing-providers-noop",
    text: "version: 1\nupdated: 2026-12-01T00:00:00+00:00\n",
    nowIso: NOW_ISO,
    ops: [{ type: "noop" }],
  },
  {
    id: "missing-followups-add",
    text: "version: 1\nupdated: 2026-12-01T00:00:00+00:00\nproviders:\n  - id: a\n",
    nowIso: NOW_ISO,
    ops: [{ type: "add", item: { kind: "resume", ref: "task-1", needs: "any" } }],
  },
  {
    id: "oneline-flow-heading-comment-preserved",
    text: "version: 1\nupdated: 2026-12-01T00:00:00+00:00\nproviders:\nfollowups: [{kind: resume, ref: a, needs: any}] # keep\n",
    nowIso: NOW_ISO,
    ops: [{ type: "clear" }],
  },
  {
    id: "delete-section-when-empty-no-notes",
    text: "version: 1\nupdated: 2026-12-01T00:00:00+00:00\nproviders:\nfollowups:\n  - kind: resume\n    ref: a\n    needs: any\n",
    nowIso: NOW_ISO,
    ops: [{ type: "clear" }],
  },
  {
    id: "keep-heading-and-notes-when-emptied",
    text: "version: 1\nupdated: 2026-12-01T00:00:00+00:00\nproviders:\nfollowups: # hdr\n  # standing note\n  - kind: resume\n    ref: a\n    needs: any\n",
    nowIso: NOW_ISO,
    ops: [{ type: "clear" }],
  },
  {
    id: "rekey-carries-inline-comments",
    text: "version: 1\nupdated: 2026-12-01T00:00:00+00:00\nproviders:\nfollowups:\n  - kind: preferred-review # k\n    ref: old-ref # r\n    needs: ui-ux-review # n\n    recorded_at: 2026-12-01T00:00:00+00:00 # t\n",
    nowIso: NOW_ISO,
    ops: [{ type: "rekey", index: 0, ref: "new-ref" }],
  },
  {
    id: "seen-at-preserves-unseen-comment-identity",
    text: "version: 1\nupdated: 2026-12-01T00:00:00+00:00\nproviders:\nfollowups:\n  - kind: resume # keep-kind\n    ref: r1 # keep-ref\n    needs: any\n  - kind: ui-review # second\n    ref: r2\n    needs: ui-ux-review\n    recorded_at: 2026-12-01T00:00:00+00:00 # keep-ts\n",
    nowIso: NOW_ISO,
    ops: [{ type: "seen_at", stamp: NOW_ISO }],
  },
  {
    id: "error-multiline-flow-col0",
    text: "providers:\nfollowups: [\n  {kind: resume, ref: a, needs: any}\n]\n",
    nowIso: NOW_ISO,
    ops: [{ type: "clear" }],
    expectKind: "error",
  },
  {
    id: "error-invalid-followups-scalar",
    text: "providers:\nfollowups: oops\n",
    nowIso: NOW_ISO,
    ops: [{ type: "clear" }],
    expectKind: "error",
  },
  {
    id: "error-not-a-mapping",
    text: "- a\n- b\n",
    nowIso: NOW_ISO,
    ops: [{ type: "clear" }],
    expectKind: "error",
  },
  {
    id: "provider-float-not-deferred",
    text: "version: 1\nupdated: 2026-12-01T00:00:00+00:00\nproviders:\n  - id: a\n    spent_usd: 1.0\nfollowups:\n  - kind: resume\n    ref: r1\n    needs: any\n    count: 3\n",
    nowIso: NOW_ISO,
    ops: [{ type: "rekey", index: 0, ref: "r2" }],
  },
  {
    id: "followup-sci-string-matches-python",
    text: "version: 1\nupdated: 2026-12-01T00:00:00+00:00\nproviders:\nfollowups:\n  - kind: resume\n    ref: r1\n    needs: any\n    note: 1e+16\n",
    nowIso: NOW_ISO,
    ops: [{ type: "rekey", index: 0, ref: "r2" }],
  },
  {
    id: "nested-dict-list-and-non-ascii",
    text: 'version: 1\nupdated: 2026-12-01T00:00:00+00:00\nproviders:\nfollowups:\n  - kind: ui-review # 日本語 note\n    ref: "café-1"\n    needs: ui-ux-review\n    recorded_at: 2026-12-01T00:00:00+00:00\n    meta: {"clé": "café"}\n    steps:\n      - name: first\n        ok: true\n      - name: second\n        ok: false\n',
    nowIso: NOW_ISO,
    ops: [{ type: "rekey", index: 0, ref: "café-2" }],
  },
  {
    id: "duplicate-keys-keep-identity-comments",
    text: "version: 1\nupdated: 2026-12-01T00:00:00+00:00\nproviders:\nfollowups:\n  - kind: resume # first\n    ref: dup\n    needs: any\n    recorded_at: 2026-12-01T00:00:00+00:00\n  - kind: resume # second\n    ref: dup\n    needs: any\n    recorded_at: 2026-12-01T00:00:00+00:00\n",
    nowIso: NOW_ISO,
    ops: [{ type: "add", item: { kind: "ui-review", ref: "new", needs: "ui-ux-review" } }],
  },
  {
    id: "unindented-comments-and-trailing-top-comment",
    text: "version: 1\nupdated: 2026-12-01T00:00:00+00:00\nproviders:\nfollowups: # hdr\n# inside top comment\n  - kind: resume # k\n    ref: r1\n    needs: any\n\n# after section\n",
    nowIso: NOW_ISO,
    ops: [{ type: "done", index: 0 }],
  },
  {
    id: "quoted-node-chars-not-deferred",
    text: 'version: 1\nupdated: 2026-12-01T00:00:00+00:00\nproviders:\n  - id: a\n    note: "a & b | c > d"\nfollowups:\n  - kind: resume\n    ref: r1\n    needs: "!claude/t2"\n    recorded_at: 2026-12-01T00:00:00+00:00\n',
    nowIso: NOW_ISO,
    ops: [{ type: "rekey", index: 0, ref: "r2" }],
  },
];

const dcase = (id: string, text: string, ops: Op[]): Case => ({
  id,
  text,
  nowIso: NOW_ISO,
  ops,
  expectKind: "defer",
});
const addA: Op[] = [{ type: "add", item: { kind: "resume", ref: "a", needs: "any" } }];
const clearOps: Op[] = [{ type: "clear" }];
const fuNum = (field: string): string =>
  `version: 1\nproviders:\nfollowups:\n  - kind: resume\n    ref: r1\n    needs: any\n    ${field}\n`;

const deferredCases: Case[] = [
  dcase("defer-bom", "\ufeffversion: 1\nproviders:\nfollowups: []\n", addA),
  dcase("defer-cr", "version: 1\r\nproviders:\r\nfollowups: []\r\n", addA),
  dcase("defer-u2028", "version: 1\u2028providers:\nfollowups: []\n", addA),
  dcase("defer-next-line-x85", "version: 1\x85providers:\nfollowups: []\n", addA),
  dcase("defer-anchor", "version: 1\nproviders:\nfollowups: &fu []\n", addA),
  dcase("defer-tag", "version: 1\nproviders:\nfollowups: !custom []\n", addA),
  dcase(
    "defer-indented-multiline-flow-followups",
    "providers:\nfollowups: [\n  {kind: resume, ref: a, needs: any}\n  ]\n",
    clearOps,
  ),
  dcase("defer-multiline-flow-scalars", "providers:\nfollowups: [a,\n  b]\n", clearOps),
  dcase("defer-float-3-0", fuNum("ratio: 3.0"), addA),
  dcase("defer-float-list", fuNum("tags: [1.0, 2.0]"), addA),
  dcase("defer-float-dict", fuNum('meta: {"a": 1.0}'), addA),
  dcase("defer-small-decimal", fuNum("tiny: 0.0000001"), addA),
  dcase("defer-sci-float", fuNum("big: 10000000000000000.0"), addA),
  dcase("defer-big-int-precision", fuNum("big: 9007199254740993"), addA),
  dcase("defer-big-int-exp", fuNum("big: 1000000000000000000000"), addA),
  dcase("defer-neg-zero", fuNum("zero: -0"), addA),
  dcase("defer-neg-zero-float", fuNum("zero: -0.0"), addA),
  dcase("defer-unicode-digits", fuNum("count: \u0661\u0662"), addA),
  dcase("defer-leading-zero", fuNum("count: 007"), addA),
  dcase("defer-tiny-exponent", fuNum("x: 0.00001"), addA),
  dcase(
    "defer-col0-list",
    "providers:\nfollowups:\n- kind: resume\n  ref: r1\n  needs: any\n",
    addA,
  ),
  dcase(
    "defer-quoted-key",
    'providers:\n"followups":\n  - kind: resume\n    ref: r1\n    needs: any\n',
    addA,
  ),
  dcase(
    "defer-dup-followups",
    "providers:\nfollowups:\n  - kind: resume\n    ref: r1\n    needs: any\nfollowups:\n  - kind: ui-review\n    ref: r2\n    needs: ui-ux-review\n",
    addA,
  ),
  dcase(
    "defer-dup-followups-float",
    "providers:\nfollowups:\n  - kind: resume\n    ref: r1\n    needs: any\n    x: 3\nfollowups:\n  - kind: resume\n    ref: r1\n    needs: any\n    x: 3.0\n",
    addA,
  ),
  dcase("defer-dup-provider-id", "providers:\n  - id: Foo\n  - id: foo\nfollowups: []\n", addA),
  dcase(
    "defer-harness-providers",
    "providers:\nharnesses:\n  claude:\n    providers:\n      - id: a\nfollowups: []\n",
    addA,
  ),
  dcase(
    "defer-harness-aliases",
    "providers:\nharnesses:\n  claude:\n    aliases:\n      x: a\nfollowups: []\n",
    addA,
  ),
];

void test("Suite 1: editFollowups matches Python _edit_followups byte-for-byte on 320+ seeded and explicit cases", () => {
  const cases = [...explicitCases, ...generateSeededCases(320)];
  assert.ok(cases.length >= 300, `expected >= 300 cases, got ${cases.length}`);
  const pyResults = runPythonCases(cases);
  cases.forEach((c, index) => {
    const py = pyResults[index];
    assert.ok(py !== undefined, `missing python result for ${c.id} (seed=${SEED})`);
    const engine = editFollowups(c.text, c.nowIso, (_, followups) => {
      for (const op of c.ops) applyOp(followups, op, c.nowIso);
    });
    if (c.expectKind === "error" || py.status === "error") {
      if (c.expectKind === "error") {
        assert.equal(
          py.status,
          "error",
          `${c.id} (seed=${SEED}): expected python error, got ${JSON.stringify(py)}`,
        );
      }
      assert.equal(
        engine.status,
        "error",
        `${c.id} (seed=${SEED}): expected error, got ${engine.status}`,
      );
      if (py.status === "error") {
        assert.equal(engine.message, py.message, `${c.id} (seed=${SEED}): error message mismatch`);
      }
      return;
    }
    assert.equal(
      py.status,
      "ok",
      `${c.id} (seed=${SEED}): unexpected python ${JSON.stringify(py)}`,
    );
    assert.equal(
      engine.status,
      "ok",
      `${c.id} (seed=${SEED}): engine returned ${JSON.stringify(engine)}`,
    );
    assert.equal(
      engine.changed,
      py.changed,
      `${c.id} (seed=${SEED}): changed mismatch\ninput=${JSON.stringify(c.text)}`,
    );
    assert.equal(
      engine.text,
      py.text,
      `${c.id} (seed=${SEED}): text mismatch\ninput=${JSON.stringify(c.text)}\nops=${JSON.stringify(c.ops)}`,
    );
  });
});

void test("Suite 1: editFollowups defers cleanly on unsupported shapes without output or mutation", () => {
  for (const c of deferredCases) {
    let mutated = false;
    const engine = editFollowups(c.text, c.nowIso, (_, followups) => {
      mutated = true;
      for (const op of c.ops) applyOp(followups, op, c.nowIso);
    });
    assert.equal(
      engine.status,
      "defer",
      `${c.id} (seed=${SEED}): expected defer, got ${JSON.stringify(engine)}`,
    );
    assert.equal(mutated, false, `${c.id} (seed=${SEED}): mutate must not run on deferred shape`);
  }
});
