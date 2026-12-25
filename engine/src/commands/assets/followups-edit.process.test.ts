// Suite 1 differential tests (#618 K2c): byte-for-byte parity with Python's _edit_followups.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { type YamlMap, type YamlValue } from "../../core/yaml.ts";
import { editFollowups } from "./followups-edit.ts";

const repoRoot = new URL("../../../", import.meta.url);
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

function generateSeededCases(count: number): Case[] {
  const rng = makeRng(SEED);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(rng() * items.length)] as T;
  const refs = [
    "pr-123",
    "org/repo#42",
    "current-task",
    "issue: #77",
    "task \"quoted\"",
    "café-review",
    "日本語-item",
    "item with spaces",
  ];
  const needs = ["any", "!claude/t2", "ui-ux-review", "provider:openai/gpt-5", "family:other"];
  const kinds = ["resume", "ui-review", "preferred-review"];
  const stamps = ["2026-12-01T00:00:00+00:00", "2026-12-20T12:34:56+00:00"];
  const headingVariants = [
    "followups:",
    "followups:  # section note",
    "followups: []",
    "followups: [] # empty note",
    "followups:   # trailing   ",
  ];
  const headerVariants = [
    () => "version: 1\nupdated: 2026-12-01T00:00:00+00:00\nproviders:\n  - id: openai\n    status: ok\n",
    () => "version: 1\nupdated: 2026-12-01T00:00:00+00:00  # keep comment\nproviders:\n  - id: alpha\n",
    () => "version: 1\nproviders:\n  - id: beta\n",
    () => "version: 1\nupdated: 2026-12-01T00:00:00+00:00\n",
    () => "providers: [] # inline\n",
    () => "",
    () => "version: 1\nupdated: 2026-12-01T00:00:00+00:00\npreferences:\n  low_threshold: 70\nproviders:\n  - id: gamma\n    note: \"café\"\n",
    () => "# top comment\nversion: 1\nupdated: 2026-12-01T00:00:00+00:00\nproviders:\n  - id: delta\n",
  ];
  const renderEntry = (index: number): string => {
    const k = pick(kinds);
    const r = pick(refs);
    const n = pick(needs);
    const c1 = rng() < 0.45 ? "  # entry comment" : "";
    const c2 = rng() < 0.4 ? " # ref note" : "";
    const c3 = rng() < 0.35 ? "  # needs note" : "";
    if (rng() < 0.2) {
      const flowC = rng() < 0.6 ? " # flow note" : "";
      const refQ = JSON.stringify(r);
      const needQ = JSON.stringify(n);
      return `  - {kind: ${k}, ref: ${refQ}, needs: ${needQ}}${flowC}`;
    }
    const lines = [
      `  - kind: ${k}${c1}`,
      `    ref: ${r.includes(" ") || r.includes("#") || r.includes('"') || r.includes("é") || r.includes("日") ? JSON.stringify(r) : r}${c2}`,
      `    needs: ${n.startsWith("!") ? JSON.stringify(n) : n}${c3}`,
    ];
    if (rng() < 0.6) lines.push(`    recorded_at: ${pick(stamps)}${rng() < 0.3 ? " # stamp" : ""}`);
    if (rng() < 0.3) lines.push(`    after: ${pick(stamps)}`);
    if (rng() < 0.25) lines.push(`    on_recovery: ${rng() < 0.5 ? "true" : "false"}`);
    if (rng() < 0.2) lines.push(`    fail_on_low: ${rng() < 0.5 ? "true" : "false"}`);
    if (rng() < 0.2) lines.push(`    thread: thread-${index}`);
    if (rng() < 0.15) lines.push(`    tags: [alpha, "beta gamma"]`);
    if (rng() < 0.12) lines.push(`    meta: {"a": 1, "b": "café"}`);
    if (rng() < 0.12) lines.push(`    count: ${Math.floor(rng() * 10)}`);
    if (rng() < 0.12) lines.push(`    ratio: 3.5`);
    return lines.join("\n");
  };

  const cases: Case[] = [];
  for (let i = 0; i < count; i++) {
    const header = pick(headerVariants)();
    const hasSection = header !== "" && rng() < 0.8;
    let body = header;
    let entryCount = 0;
    if (hasSection) {
      const heading = pick(headingVariants);
      const isEmptyHeading = heading.includes("[]");
      const secLines: string[] = [heading];
      if (!isEmptyHeading) {
        if (rng() < 0.45) secLines.push("  # standing note");
        if (rng() < 0.2) secLines.push("# unindented note inside followups");
        entryCount = Math.floor(rng() * 4);
        for (let e = 0; e < entryCount; e++) {
          secLines.push(renderEntry(e));
          if (rng() < 0.2) secLines.push("  # mid note");
        }
      }
      if (rng() < 0.25) secLines.push("");
      if (rng() < 0.25) secLines.push("# trailing top comment");
      body += secLines.join("\n") + (rng() < 0.1 ? "" : "\n");
      if (rng() < 0.25) body += "harnesses:\n  claude: {}\n";
    } else if (body !== "" && rng() < 0.1) {
      body = body.slice(0, -1);
    }

    const opCount = 1 + Math.floor(rng() * 3);
    const ops: Op[] = [];
    for (let o = 0; o < opCount; o++) {
      const roll = rng();
      if (roll < 0.22) {
        const k = pick(kinds);
        const item: Record<string, string | boolean | number | null | string[]> = {
          kind: k,
          ref: pick(refs),
          needs: pick(needs),
        };
        if (rng() < 0.4) item.after = pick(stamps);
        if (rng() < 0.3) item.on_recovery = rng() < 0.5;
        if (rng() < 0.2) item.fail_on_low = true;
        if (rng() < 0.2) item.thread = `thr-${o}`;
        if (rng() < 0.15) item.note = null;
        if (rng() < 0.15) item.tags = ["x", "y z"];
        ops.push({ type: "add", item });
      } else if (roll < 0.4) {
        ops.push({ type: "done", index: entryCount > 0 ? Math.floor(rng() * entryCount) : 0 });
      } else if (roll < 0.56) {
        ops.push({
          type: "rekey",
          index: entryCount > 0 ? Math.floor(rng() * entryCount) : 0,
          ref: pick(refs),
        });
      } else if (roll < 0.68) {
        const indices = Array.from({ length: entryCount }, (_, idx) => idx).filter(() => rng() < 0.5);
        ops.push({ type: "expire", indices });
      } else if (roll < 0.8) {
        ops.push({
          type: "restore",
          items: [
            {
              kind: pick(kinds),
              ref: pick(refs),
              needs: pick(needs),
              seen_at: "2026-11-01T00:00:00+00:00",
            },
          ],
        });
      } else if (roll < 0.9) {
        ops.push({ type: "seen_at", stamp: NOW_ISO });
      } else if (roll < 0.96) {
        ops.push({ type: "clear" });
      } else {
        ops.push({ type: "noop" });
      }
    }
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
];

const deferredCases: Case[] = [
  {
    id: "defer-bom",
    text: "\ufeffversion: 1\nproviders:\nfollowups: []\n",
    nowIso: NOW_ISO,
    ops: [{ type: "add", item: { kind: "resume", ref: "a", needs: "any" } }],
    expectKind: "defer",
  },
  {
    id: "defer-cr",
    text: "version: 1\r\nproviders:\r\nfollowups: []\r\n",
    nowIso: NOW_ISO,
    ops: [{ type: "add", item: { kind: "resume", ref: "a", needs: "any" } }],
    expectKind: "defer",
  },
  {
    id: "defer-u2028",
    text: "version: 1\u2028providers:\nfollowups: []\n",
    nowIso: NOW_ISO,
    ops: [{ type: "add", item: { kind: "resume", ref: "a", needs: "any" } }],
    expectKind: "defer",
  },
  {
    id: "defer-next-line-x85",
    text: "version: 1\x85providers:\nfollowups: []\n",
    nowIso: NOW_ISO,
    ops: [{ type: "add", item: { kind: "resume", ref: "a", needs: "any" } }],
    expectKind: "defer",
  },
  {
    id: "defer-anchor",
    text: "version: 1\nproviders:\nfollowups: &fu []\n",
    nowIso: NOW_ISO,
    ops: [{ type: "add", item: { kind: "resume", ref: "a", needs: "any" } }],
    expectKind: "defer",
  },
  {
    id: "defer-tag",
    text: "version: 1\nproviders:\nfollowups: !custom []\n",
    nowIso: NOW_ISO,
    ops: [{ type: "add", item: { kind: "resume", ref: "a", needs: "any" } }],
    expectKind: "defer",
  },
  {
    id: "defer-indented-multiline-flow-followups",
    text: "providers:\nfollowups: [\n  {kind: resume, ref: a, needs: any}\n  ]\n",
    nowIso: NOW_ISO,
    ops: [{ type: "clear" }],
    expectKind: "defer",
  },
  {
    id: "defer-multiline-flow-scalars",
    text: "providers:\nfollowups: [a,\n  b]\n",
    nowIso: NOW_ISO,
    ops: [{ type: "clear" }],
    expectKind: "defer",
  },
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
      assert.equal(engine.status, "error", `${c.id} (seed=${SEED}): expected error, got ${engine.status}`);
      if (py.status === "error" && engine.status === "error") {
        assert.equal(engine.message, py.message, `${c.id} (seed=${SEED}): error message mismatch`);
      }
      return;
    }
    assert.equal(py.status, "ok", `${c.id} (seed=${SEED}): unexpected python ${JSON.stringify(py)}`);
    assert.equal(engine.status, "ok", `${c.id} (seed=${SEED}): engine returned ${JSON.stringify(engine)}`);
    assert.equal(engine.changed, py.changed, `${c.id} (seed=${SEED}): changed mismatch\ninput=${JSON.stringify(c.text)}`);
    assert.equal(engine.text, py.text, `${c.id} (seed=${SEED}): text mismatch\ninput=${JSON.stringify(c.text)}\nops=${JSON.stringify(c.ops)}`);
  });
});

void test("Suite 1: editFollowups defers cleanly on unsupported shapes without output or mutation", () => {
  for (const c of deferredCases) {
    const before = c.text;
    let mutated = false;
    const engine = editFollowups(c.text, c.nowIso, (_, followups) => {
      mutated = true;
      for (const op of c.ops) applyOp(followups, op, c.nowIso);
    });
    assert.equal(engine.status, "defer", `${c.id} (seed=${SEED}): expected defer, got ${JSON.stringify(engine)}`);
    assert.equal(mutated, false, `${c.id} (seed=${SEED}): mutate must not run on deferred shape`);
    assert.equal(c.text, before, `${c.id} (seed=${SEED}): input mutated`);
  }
});
