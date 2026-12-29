// Differential parity of `check` on a host that sets tier floors, avoided models, approvals and
// decimal scores: a handled answer is `orch.py check`'s bytes, and a refused value defers.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { runOpsCommand } from "./entry.ts";

const root = new URL("../../../../", import.meta.url).pathname;
const scripts = join(root, "skills/agent-orchestration/scripts");

// One interpreter for a whole batch; each case has its own directory, assets and local catalog.
const BATCH = `
import contextlib, io, json, os, sys
sys.path.insert(0, sys.argv[1])
import orch
out = []
for argv, cwd in json.load(sys.stdin):
    os.chdir(cwd)
    sys.argv = ["orch.py", "check", *argv]
    text = io.StringIO()
    with contextlib.redirect_stdout(text):
        try:
            code = orch.main()
        except SystemExit as exit:
            code = exit.code
        except Exception as error:
            code = "raised " + type(error).__name__
    out.append([code or 0, text.getvalue()])
print(json.dumps(out))
`;

type Case = { name: string; assets?: string; local?: string; args?: string[] };

/** Runs every case in both and returns which ones the port answered, as Python did. */
function answered(cases: Case[]): boolean[] {
  const dir = mkdtempSync(join(tmpdir(), "check-notes-"));
  try {
    const env = { HOME: dir, PATH: process.env.PATH ?? "/usr/bin:/bin" };
    const rows = cases.map((spec, at) => {
      const cwd = join(dir, String(at));
      mkdirSync(cwd);
      writeFileSync(join(cwd, "a.yaml"), spec.assets ?? "");
      if (spec.local !== undefined) writeFileSync(join(cwd, "catalog.local.yaml"), spec.local);
      return [["--assets", "a.yaml", ...(spec.args ?? [])], cwd] as const;
    });
    const ports = rows.map(([argv, cwd]) => runOpsCommand("check", argv, { cwd, env }));
    const asked = rows.filter((_, at) => ports[at]?.status === "handled");
    const python = spawnSync("python3", ["-I", "-c", BATCH, scripts], {
      cwd: dir,
      env,
      input: JSON.stringify(asked),
      encoding: "utf8",
      timeout: 300_000,
    });
    assert.equal(python.status, 0, python.stderr);
    const answers = JSON.parse(python.stdout) as [number, string][];
    let next = 0;
    return ports.map((port, at) => {
      if (port.status !== "handled") return false;
      const [exitCode, stdout] = answers[next++] ?? [-1, ""];
      const spec = cases[at];
      const shown = `${spec?.name}\n${spec?.assets ?? ""}${spec?.local ?? ""}`;
      assert.deepEqual(port, { status: "handled", exitCode, stdout, stderr: "" }, shown);
      return true;
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const POOLS = "providers:\n  - {id: acme, policy: avoid}\n  - {id: other, policy: avoid}\n";
const prefs = (body: string): string => `preferences:\n${body}${POOLS}`;
const emergency = (...entries: string[]): string =>
  prefs(`  approved_emergency:\n${entries.map((entry) => `    - ${entry}\n`).join("")}`);
const avoid = (list: string): string => prefs(`  models:\n    avoid: ${list}\n`);

const LOCAL = (scores: string, extra = "", rating = "rated, source: aa-v5"): string =>
  `models:\n  - {id: acme-one, name: Acme One, family: acme, cost: normal, rating: ${rating}, scores: ${scores}${extra}}\n`;

const LETTERS = "a b c d e f g h i j k l".split(" ");

const HANDLED: Case[] = [
  { name: "tier floors", assets: prefs("  tier_floors: {T1: 10, T2: 30.5, T3: 45, T4: 60}\n") },
  { name: "tier floors, unknown tier", assets: prefs("  tier_floors: {T9: -1}\n") },
  { name: "tier floors null", assets: prefs("  tier_floors: null\n") },
  {
    name: "tier floors block",
    assets: prefs("  tier_floors:\n    T1: 1\n    T2: 2\n    T3: 3\n    T4: 4\n"),
  },
  { name: "upstream auto", assets: prefs("  retro:\n    upstream_auto: [a/b, Org-1/repo.x_y]\n") },
  { name: "upstream empty", assets: prefs("  retro:\n    upstream_auto: []\n") },
  { name: "avoid known", assets: avoid("[claude-opus-5-5, gpt-6-luna]") },
  { name: "avoid unknown", assets: avoid("[no-such-model, gpt-6-luna, no-such-model]") },
  { name: "avoid quoted", assets: avoid(`["it's (x)", 'a "b"', Claude Opus 5.5]`) },
  { name: "avoid many", assets: avoid(`[${LETTERS.map((c) => `no-${c}`).join(", ")}]`) },
  {
    name: "avoid many, full",
    assets: avoid(`[${LETTERS.map((c) => `no-${c}`).join(", ")}]`),
    args: ["--full"],
  },
  {
    name: "avoid beside a local model",
    assets: avoid("[Acme One, nope]"),
    local: LOCAL("{high: 40}"),
  },
  {
    name: "avoid ambiguous",
    assets: avoid("[shared]"),
    local:
      "models:\n  - {id: a-one, name: A, aliases: [shared], family: acme, cost: normal, rating: unrated}\n" +
      "  - {id: a-two, name: B, aliases: [shared], family: acme, cost: normal, rating: unrated}\n",
  },
  {
    name: "every warning with local lineage",
    assets: `${prefs('  models:\n    avoid: [nope]\n  approved_emergency: ["zed:*"]\n')}`,
    local: LOCAL("{high: 40.0}", ", replaces: gpt-6-luna"),
  },
  { name: "emergency empty", assets: prefs("  approved_emergency: []\n") },
  { name: "fast listed and unlisted", assets: prefs("  approved_fast: [acme, zed, zed]\n") },
  {
    name: "fast maps",
    assets: prefs(
      "  approved_fast: [{target: zed, tier: ultrafast}, {target: acme, until: reset:weekly}]\n",
    ),
  },
  { name: "bad emergency string", assets: emergency("nope", "nope@max") },
  { name: "bad fast string", assets: prefs('  approved_fast: ["bad target"]\n') },
  {
    name: "approval and escalation errors",
    assets: prefs('  approved_fast: ["bad target"]\n  escalation: {max: 9}\n'),
  },
  { name: "emergency ids", assets: emergency("claude-opus-5-5", "claude-opus-5-5@max", "acme:*") },
  { name: "emergency unlisted", assets: emergency("zed:*", "other/pool:*", "zed:*", "other:*") },
  {
    name: "emergency unlisted, past the cap",
    assets: emergency(...LETTERS.map((c) => `pool-${c}:*`)),
  },
  {
    name: "emergency maps",
    assets: emergency(
      "{target: claude-opus-5-5, until: 2020-01-01T00:00:00Z}",
      "{target: claude-opus-5-5, until: 2030-01-01T00:00:00.123+05:30}",
      "{target: claude-opus-5-5, until: reset}",
      "{target: claude-opus-5-5, until: reset:weekly}",
      "{target: claude-opus-5-5, until: reset:Weekly}",
      "{target: claude-opus-5-5, until: next-reset}",
      "{target: claude-opus-5-5, until: next-reset, backstop: 2030-01-01T00:00:00Z}",
      '{target: "nope:*", when: {role: [reviewer], risk: [high], complexity: [hard], min_headroom: 5}}',
    ),
  },
  {
    name: "emergency block map",
    assets: prefs(
      "  approved_emergency:\n    - target: gpt-6-luna\n      when:\n        role: [implementer]\n",
    ),
  },
  {
    name: "emergency effort added locally",
    assets: emergency("acme-one@turbo"),
    local: "emergency_efforts: [turbo]\n" + LOCAL("{high: 40}"),
  },
  { name: "scores with decimals", local: LOCAL("{low: 8.0, medium: 7.5, high: 40.0, max: -0.0}") },
  { name: "estimate with decimals", local: LOCAL("{high: 8.0}", "", "estimated") },
  {
    name: "scores block with decimals",
    local:
      "models:\n  - id: acme-one\n    name: A\n    family: acme\n    cost: normal\n    rating: estimated\n" +
      "    scores:\n      low: 8.0\n      high: 9.0\n",
  },
  {
    name: "a scores section",
    local: "scores:\n  acme: {a: 8.0, b: 7.5}\n  other:\n    c: 1.0\n" + LOCAL("{high: 1.0}"),
  },
  { name: "a scores section alone", local: "scores:\n  key: {a: 8.0, b: 7.5}\n" },
];

const REFUSED: Case[] = [
  { name: "tier floor text", assets: prefs("  tier_floors: {T1: x}\n") },
  { name: "tier floor bool", assets: prefs("  tier_floors: {T1: true}\n") },
  { name: "tier floors list", assets: prefs("  tier_floors: [1]\n") },
  { name: "upstream not a repo", assets: prefs("  retro:\n    upstream_auto: [a]\n") },
  { name: "upstream dot repo", assets: prefs("  retro:\n    upstream_auto: [a/..]\n") },
  { name: "upstream null", assets: prefs("  retro:\n    upstream_auto: null\n") },
  { name: "upstream non-ASCII", assets: prefs("  retro:\n    upstream_auto: [a/bé]\n") },
  { name: "avoid null", assets: avoid("null") },
  { name: "avoid number", assets: avoid("[3]") },
  { name: "avoid blank", assets: avoid('["  "]') },
  { name: "avoid non-ASCII", assets: avoid("[modèle]") },
  { name: "models null", assets: prefs("  models: null\n") },
  { name: "models unknown key", assets: prefs("  models:\n    nope: []\n") },
  { name: "emergency null", assets: prefs("  approved_emergency: null\n") },
  { name: "emergency text", assets: prefs("  approved_emergency: claude\n") },
  ...[
    "3",
    "{target: nope}",
    "{until: reset}",
    '{target: "claude:*", until: null}',
    '{target: "claude:*", until: 2030-01-01}',
    '{target: "claude:*", until: reset:my-window}',
    '{target: "claude:*", until: RESET}',
    '{target: "claude:*", until: Reset:5h}',
    '{target: "claude:*", extra: 1}',
    '{target: "claude:*", backstop: 2030-01-01T00:00:00Z}',
    '{target: "claude:*", until: next-reset, backstop: x}',
    '{target: "claude:*", until: next-reset, bound: []}',
    '{target: "claude:*", when: null}',
    '{target: "claude:*", when: {role: []}}',
    '{target: "claude:*", when: {role: [boss]}}',
    '{target: "claude:*", when: {min_headroom: 101}}',
    '{target: "claude:*", when: {nope: [a]}}',
  ].map((entry) => ({ name: `emergency ${entry}`, assets: emergency(entry) })),
  {
    name: "an assets integer written as a decimal",
    assets: prefs("  tick:\n    timer_minutes: 3.0\n"),
  },
  { name: "a decimal under an assets scores key", assets: prefs("  scores: {a: 8.0}\n") },
  {
    name: "a local context window written as a decimal",
    local: LOCAL("{high: 1}", ", context_window: 8.0"),
  },
  {
    name: "a context window after a scores block",
    local:
      "models:\n  - id: a\n    scores:\n      high: 1.0\n    context_window: 8.0\n    name: a\n" +
      "    family: a\n    cost: normal\n    rating: unrated\n",
  },
  { name: "a long score", local: LOCAL("{high: 0.00000000000000}") },
  {
    name: "a local emergency effort that is not a list",
    local: "emergency_efforts: max\n" + LOCAL("{high: 1}"),
  },
  {
    name: "a numeric local id",
    local: "models:\n  - {id: 123, name: a, family: a, cost: normal, rating: unrated}\n",
  },
];

await test("well-formed preferences answer as Python does", { timeout: 600_000 }, () => {
  const results = answered(HANDLED);
  assert.deepEqual(
    HANDLED.filter((_, at) => results[at] !== true).map((spec) => spec.name),
    [],
  );
});

await test("approval reports match Python", { timeout: 120_000 }, () => {
  const cases = HANDLED.filter((spec) =>
    [
      "fast listed and unlisted",
      "fast maps",
      "bad emergency string",
      "bad fast string",
      "approval and escalation errors",
    ].includes(spec.name),
  );
  assert.deepEqual(
    answered(cases),
    cases.map(() => true),
  );
});

await test("a value Python refuses or cannot read here defers", { timeout: 600_000 }, () => {
  const results = answered(REFUSED);
  assert.deepEqual(
    REFUSED.filter((_, at) => results[at] === true).map((spec) => spec.name),
    [],
  );
});

await test("a reviewer-selection rejection defers by its own reason", () => {
  const dir = mkdtempSync(join(tmpdir(), "check-notes-"));
  try {
    writeFileSync(join(dir, "a.yaml"), "");
    for (const local of ["models:\n  - {id: 123}\n", "emergency_efforts: max\n"]) {
      writeFileSync(join(dir, "catalog.local.yaml"), local);
      const env = { HOME: dir, PATH: process.env.PATH ?? "/usr/bin:/bin" };
      const port = runOpsCommand("check", ["--assets", "a.yaml"], { cwd: dir, env });
      assert.ok(port.status === "defer", local);
      assert.ok(!port.reason.startsWith("handler failed"), port.reason);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A seeded generator: every run sees the same hosts. */
function generator(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 48_271) % 2_147_483_647;
    return state / 2_147_483_647;
  };
}

const TARGETS = [
  "claude-opus-5-5",
  "gpt-6-luna",
  "claude-opus-5-5@max",
  "gpt-6-luna@ultra",
  "acme:*",
  "zed:*",
  "a.b/c:*",
  "claude-opus-5-5",
  "nope",
];
const UNTILS = [
  "",
  "",
  "reset",
  "Reset",
  "reset:Weekly",
  "reset:5h",
  "next-reset",
  "2030-01-01T00:00:00Z",
  "2030-01-01",
];
const WHENS = ["", "", "{role: [reviewer]}", "{min_headroom: 10}", "{risk: [low]}", "{risk: low}"];
const NAMES = ["claude-opus-5-5", "Claude Opus 5.5", "opus", "nope", "codex:gpt-6-luna", "x y"];
const NUMBERS = ["8.0", "7.5", "40", "0.0", "-3.0"];

function host(next: () => number): Case {
  const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)] as T;
  const some = <T>(make: () => T, most: number): T[] =>
    Array.from({ length: Math.floor(next() * (most + 1)) }, make);
  const entry = (): string => {
    const [target, until, when] = [pick(TARGETS), pick(UNTILS), pick(WHENS)];
    if (until === "" && when === "") return `"${target}"`;
    const fields = [`target: "${target}"`, until && `until: ${until}`, when && `when: ${when}`];
    return `{${fields.filter(Boolean).join(", ")}}`;
  };
  const approved = some(entry, 3).map((item) => `    - ${item}\n`);
  const body =
    (next() < 0.6
      ? `  approved_emergency:${approved.length === 0 ? " []\n" : `\n${approved.join("")}`}`
      : "") +
    (next() < 0.6 ? `  models:\n    avoid: [${some(() => pick(NAMES), 4).join(", ")}]\n` : "") +
    (next() < 0.4 ? `  tier_floors: {T1: ${pick(["1", "2.5", "3.0"])}, T4: 60}\n` : "") +
    (next() < 0.4
      ? `  retro:\n    upstream_auto: [${some(() => pick(["a/b", "c/d.e", "f"]), 2).join(", ")}]\n`
      : "");
  const scores = `{low: ${pick(NUMBERS)}, high: ${pick(NUMBERS)}}`;
  return {
    name: "generated",
    assets: prefs(body || "  report_acks: true\n"),
    ...(next() < 0.4 ? { local: LOCAL(scores) } : {}),
    args: next() < 0.2 ? ["--full"] : [],
  };
}

await test("generated hosts answer as Python or defer", { timeout: 600_000 }, () => {
  const next = generator(617);
  const results = answered(Array.from({ length: 800 }, () => host(next)));
  const count = results.filter(Boolean).length;
  assert.ok(count > 250, `only ${String(count)} of 800 answered`);
});
