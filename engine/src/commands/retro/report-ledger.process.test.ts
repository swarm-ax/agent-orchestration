// The plain `retro-check --repo R` report against `orch.py`: the same bytes and exit code; neither
// writes. Forms the port does not model defer.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { runRetroUpstream } from "./entry.ts";

const ORACLE = join(import.meta.dirname, "../../../../skills/agent-orchestration/scripts/orch.py");
const NOW = "2026-12-20T12:00:00+00:00";
const ARCHIVE = "ledger.jsonl.archive-0000000000000001";

const lines = (...rows: object[]): string => rows.map((row) => JSON.stringify(row) + "\n").join("");
const at = (hour: string, day = "20"): string => `2026-12-${day}T${hour}:00:00+00:00`;
const friction = (more: object = {}, ts = at("11")): object => ({
  ts,
  event: "friction",
  repo: "demo",
  ref: "7",
  severity: "P2",
  category: "tooling",
  ...more,
});
const retro = (ts: string, more: object = {}): object => ({
  ts,
  event: "retro",
  repo: "demo",
  claim: "c-1",
  ...more,
});
const start = (ts: string, more: object = {}): object => retro(ts, { phase: "start", ...more });
const three = lines(friction(), friction({ category: "unknown" }), friction({ severity: "P3" }));

type Case = {
  name: string;
  active?: string;
  archive?: string;
  flags?: string[];
  files?: Record<string, string>;
  repo?: string;
};

/** Past the 80 characters Python shows whole. */
const LONG = "r".repeat(90);

const answered: Case[] = [
  { name: "no row for this repository", active: lines(friction({ repo: "other" })) },
  { name: "rows below the threshold", active: lines(friction(), friction({ severity: "P3" })) },
  { name: "three rows make a retro due", active: three },
  { name: "one P0 is urgent", active: lines(friction({ severity: "P0" })) },
  { name: "rows spanning an archive", archive: three, active: lines(friction()) },
  {
    name: "a stale start",
    active: three + lines(start(at("01"), { claim: "old" })),
  },
  {
    name: "a closed retro holds for the minimum gap",
    active: lines(start(at("09"))) + lines(retro(at("10"))) + three,
  },
  {
    name: "a closed retro keeps deferred rows",
    archive: three + lines(start(at("10", "18"))),
    active: lines(retro(at("11", "18"), { deferred: [1, 2] }), friction()),
  },
  {
    name: "rows a filing holds",
    active:
      three +
      lines(
        { ts: at("11"), event: "filing", repo: "demo", ref: "g", rows: [1, 2], claim: "c-1" },
        { ts: at("11"), event: "filing", repo: "demo", ref: "h", rows: [3], issue: "#9" },
      ),
  },
  { name: "rows with a linked issue", active: lines(friction({ issue: "#4" }), friction()) },
  { name: "a running retro", active: three + lines(start(at("11"))) },
  {
    name: "an exempt dispatch and a running retro",
    active: lines(start(at("11")), {
      ts: at("11"),
      event: "dispatch-exempt",
      repo: "demo",
      ref: "3",
    }),
  },
  {
    name: "the claim of a running retro",
    active: three + lines(start(at("11")), friction()),
    flags: ["--claim", "c-1"],
  },
  {
    name: "a wrong claim",
    active: three + lines(start(at("11"))),
    flags: ["--claim", "c-2"],
  },
  { name: "a claim without a retro", active: three, flags: ["--claim", "c-1"] },
  {
    name: "gate friction",
    active:
      three +
      [1, 2, 3]
        .flatMap((n) =>
          ["held", "resolved-override"].map((reason) =>
            lines({ ts: at("11"), event: "gate", gate: "land-check", reason, ref: `demo/${n}` }),
          ),
        )
        .join(""),
  },
  {
    name: "ledger gaps",
    active:
      three +
      lines(
        { ts: at("11"), event: "select", repo: "demo", ref: "8", role: "implementer" },
        { ts: at("11"), event: "select", repo: "demo", ref: "9", role: "reviewer" },
        { ts: at("11"), event: "complete", repo: "demo", ref: "10", select_missing: true },
        { ts: at("11"), event: "select", repo: "demo" },
      ),
  },
  {
    name: "a recurring signature",
    active:
      three +
      lines(
        friction({ signature: "tool:git:lock" }),
        friction({ signature: "tool:git:lock", ref: "8" }),
      ),
  },
  {
    name: "many categories",
    active: lines(...Array.from({ length: 12 }, (_, n) => friction({ category: `c${String(n)}` }))),
  },
  {
    name: "a half percentage of unknown",
    active: lines(
      ...Array.from({ length: 8 }, (_, n) => friction({ category: n === 0 ? "unknown" : "x" })),
    ),
  },
  {
    name: "a plan issue in the backlog",
    active: three + lines(friction({ ref: "#5" })),
    files: {
      "plans/p.md":
        "# Plan\n\nrepo: demo\n\n## Items\n\n" +
        "| id | item | state | ref | risk | effort | role | deps | notes |\n" +
        "|---|---|---|---|---|---|---|---|---|\n" +
        "| 1 | do it | pendiente | #5 | low | S | implementer | - | - |\n",
    },
  },
  {
    name: "a daily ledger drop",
    active:
      lines(...Array.from({ length: 25 }, () => friction({ repo: "demo" }, at("09", "19")))) +
      three,
  },
  {
    name: "thread snapshots seen before and after the closed retro",
    active: lines(start(at("10", "18"))) + lines(retro(at("11", "18"))) + three,
    files: {
      "plans/p.threads.json": JSON.stringify({
        repo: "demo",
        updated_at: at("10", "17"),
        threads: [
          { id: "a", ref: "20", state: "done", role: "implementer" },
          { id: "b", ref: "21", state: "done", role: "implementer", progress_at: at("12", "19") },
          { id: "c", ref: "22", state: "running", role: "reviewer" },
        ],
      }),
    },
  },
  // Its own rows would defer in the audit (a name past 50), so the report has none to show.
  {
    name: "a repository name past 80 characters",
    repo: LONG,
    active: lines(friction({ repo: "other" })),
  },
  {
    name: "a repository name of 80 characters",
    repo: LONG.slice(0, 80),
    active: lines(friction({ repo: "other" })),
  },
  {
    name: "a filing that names line true",
    active:
      three + lines({ ts: at("11"), event: "filing", repo: "demo", ref: "g", rows: [true, 2] }),
  },
  {
    name: "a closing row that keeps line true",
    archive: three + lines(start(at("10", "18"))),
    active: lines(retro(at("11", "18"), { deferred: [true] }), friction()),
  },
  {
    name: "an open backlog issue with a matching occurrence",
    active: three + lines(friction({ issue: "o/demo#5" }), friction({ ref: "#5" })),
    files: {
      ".forge-states.json": JSON.stringify({
        "o/demo": { "5": { state: "open", ts: "2026-12-20T11:59:00+00:00" } },
      }),
    },
  },
];

const deferred: Case[] = [
  { name: "--full", active: three, flags: ["--full"] },
  { name: "a category that is not text", active: lines(friction({ category: 4 })) },
  { name: "a row only Python decodes", active: three + '{"event":"friction","n":NaN}\n' },
  {
    name: "a filing whose line numbers are lists",
    active: three + lines({ ts: at("11"), event: "filing", repo: "demo", ref: "g", rows: [[1]] }),
  },
  { name: "retro settings", active: three, files: { "assets.yaml": "retro: {}\n" } },
  { name: "a split ledger", active: three, files: { "ledger.jsonl.order": "" } },
];

function sandbox(spec: Case) {
  const root = mkdtempSync(join(tmpdir(), "retro-report-"));
  const cfg = join(root, "cfg");
  const work = join(root, "work");
  for (const dir of [join(cfg, "plans"), work]) mkdirSync(dir, { recursive: true });
  const assetsPath = join(cfg, "assets.yaml");
  const files = {
    "assets.yaml": "providers: []\n",
    "ledger.jsonl": spec.active ?? "",
    ...(spec.archive === undefined ? {} : { [ARCHIVE]: spec.archive }),
    ...spec.files,
  };
  for (const [name, content] of Object.entries(files)) writeFileSync(join(cfg, name), content);
  const env: Record<string, string> = {
    PATH: "/usr/bin:/bin",
    HOME: root,
    XDG_STATE_HOME: join(root, "state"),
    XDG_CACHE_HOME: join(root, "cache"),
    XDG_CONFIG_HOME: join(root, ".config"),
    AGENT_ORCHESTRATION_ASSETS: assetsPath,
    LANG: "C.UTF-8",
    PYTHONDONTWRITEBYTECODE: "1",
    _AO_HANDED_OFF: "1",
    ...(process.env.TZ === undefined ? {} : { TZ: process.env.TZ }),
  };
  return { root, cfg, work, assetsPath, env };
}

const tree = (cfg: string): string[] =>
  readdirSync(cfg, { recursive: true, encoding: "utf8" })
    .sort()
    .map((name) => (name === "plans" ? name : `${name}:${readFileSync(join(cfg, name), "utf8")}`));

const argvOf = (spec: Case): string[] => [
  "--repo",
  spec.repo ?? "demo",
  ...(spec.flags ?? []),
  "--now",
  NOW,
];

const port = (box: ReturnType<typeof sandbox>, argv: string[]) =>
  runRetroUpstream("retro-check", argv, {
    cwd: box.work,
    assetsPath: box.assetsPath,
    env: box.env,
  });

for (const spec of answered) {
  void test(`matches: ${spec.name}`, () => {
    const box = sandbox(spec);
    try {
      const before = tree(box.cfg);
      const result = port(box, argvOf(spec));
      assert.ok(result.status === "handled", result.status === "defer" ? result.reason : "");
      assert.deepEqual(tree(box.cfg), before, "the report wrote");
      const run = spawnSync("python3", [ORACLE, "retro-check", ...argvOf(spec)], {
        cwd: box.work,
        env: box.env,
        encoding: "utf8",
        timeout: 60_000,
      });
      assert.deepEqual(
        { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr },
        { exitCode: run.status, stdout: run.stdout, stderr: run.stderr },
      );
    } finally {
      rmSync(box.root, { recursive: true, force: true });
    }
  });
}

for (const spec of deferred) {
  void test(`defers without a write: ${spec.name}`, () => {
    const box = sandbox(spec);
    try {
      const before = tree(box.cfg);
      assert.equal(port(box, argvOf(spec)).status, "defer");
      assert.deepEqual(tree(box.cfg), before);
    } finally {
      rmSync(box.root, { recursive: true, force: true });
    }
  });
}

// Every field that decides something, holding each empty value JSON has. The port answers as
// Python does, or defers: Python truthiness is not JavaScript's for `[]` and `{}`.
const EMPTY = ["[]", "{}", '""', "0", "0.0", "null", "false"];
const HOLE = "@EMPTY@";
const holed = (value: string, ...rows: object[]): string =>
  lines(...rows).replaceAll(JSON.stringify(HOLE), value);
const filed = (more: object): object => ({
  ts: at("11"),
  event: "filing",
  repo: "demo",
  ref: "g",
  rows: [1],
  claim: "c-1",
  ...more,
});
const dispatched = (more: object): object => ({
  ts: at("11"),
  event: "dispatch-exempt",
  repo: "demo",
  ref: "3",
  ...more,
});
const reserved = (more: object): object =>
  dispatched({ reservation_state: "confirmed", expires_at: at("23"), ...more });

const urgent = friction({ severity: "P0" });
const fields: Record<string, (hole: string) => object[]> = {
  "friction signature": () => [friction({ severity: "P0", signature: HOLE })],
  "friction issue": () => [friction({ severity: "P0", issue: HOLE })],
  "friction severity": () => [friction({ severity: HOLE })],
  "friction category": () => [friction({ severity: "P0", category: HOLE })],
  "friction repo": () => [friction({ severity: "P0", repo: HOLE })],
  "friction event": () => [friction({ event: HOLE }), urgent],
  "friction ts": () => [friction({ severity: "P0", ts: HOLE })],
  "filing released": () => [urgent, filed({ released: HOLE })],
  "filing issue": () => [urgent, filed({ issue: HOLE })],
  "filing rows": () => [urgent, filed({ rows: HOLE })],
  "filing ref": () => [urgent, filed({ ref: HOLE })],
  "filing ts": () => [urgent, filed({ ts: HOLE })],
  "start phase": () => [urgent, retro(at("11"), { phase: HOLE })],
  "start ts": () => [urgent, start(HOLE)],
  "start claim": () => [urgent, start(at("11"), { claim: HOLE })],
  "closing ts": () => [urgent, start(at("09")), retro(HOLE), urgent],
  "closing and start ts": () => [urgent, start(HOLE), retro(HOLE), urgent],
  "closing deferred": () => [urgent, start(at("09")), retro(at("10"), { deferred: HOLE })],
  "dispatch reservation_state": () => [dispatched({ reservation_state: HOLE }), urgent],
  "dispatch signature": () => [reserved({ signature: HOLE }), urgent],
  "dispatch ts": () => [dispatched({ ts: HOLE }), urgent],
  "complete select_missing": () => [
    urgent,
    { ts: at("11"), event: "complete", repo: "demo", ref: "8", select_missing: HOLE },
  ],
  "select ref": () => [urgent, { ts: at("11"), event: "select", repo: "demo", ref: HOLE }],
  "select signature": () => [
    urgent,
    { ts: at("11"), event: "select", repo: "demo", ref: "8", signature: HOLE },
  ],
  "gate ref": () => [urgent, { ts: at("11"), event: "gate", gate: "g", reason: "held", ref: HOLE }],
};

const emptied: Case[] = [
  ...Object.entries(fields).flatMap(([field, rows]) =>
    EMPTY.map((value) => ({ name: `${field} ${value}`, active: holed(value, ...rows(value)) })),
  ),
  ...EMPTY.map((value) => ({
    name: `thread progress_at ${value}`,
    active: lines(start(at("10", "18")), retro(at("11", "18")), urgent),
    files: {
      "plans/p.threads.json": `{"repo":"demo","updated_at":"${at("12", "19")}","threads":[{"id":"a","ref":"20","state":"done","role":"implementer","progress_at":${value}}]}`,
    },
  })),
  ...[
    "retro",
    "preferences",
    "preferences.ledger",
    "preferences.ledger.repo_aliases",
    "preferences.priority",
  ].flatMap((key) =>
    EMPTY.map((value) => {
      const path = key.split(".");
      const yaml = path
        .map((part, depth) => `${"  ".repeat(depth)}${part}:`)
        .join("\n")
        .concat(` ${value}\n`);
      return { name: `assets ${key} ${value}`, active: three, files: { "assets.yaml": yaml } };
    }),
  ),
];

/** The fields whose empty values Python reads as absent, so the port must answer, not defer. */
const NATIVE = ["friction signature ", "friction issue ", "filing released "];

const oracle = (box: ReturnType<typeof sandbox>, argv: string[]) => {
  const run = spawnSync("python3", [ORACLE, "retro-check", ...argv], {
    cwd: box.work,
    env: box.env,
    encoding: "utf8",
    timeout: 60_000,
  });
  return { exitCode: run.status, stdout: run.stdout, stderr: run.stderr };
};

for (const spec of emptied) {
  void test(`empty value: ${spec.name}`, (t) => {
    const box = sandbox(spec);
    try {
      const before = tree(box.cfg);
      const result = port(box, argvOf(spec));
      assert.deepEqual(tree(box.cfg), before, "the report wrote");
      t.diagnostic(`outcome ${result.status}`);
      if (result.status === "defer") {
        assert.ok(!NATIVE.some((field) => spec.name.startsWith(field)), result.reason);
        return;
      }
      const { exitCode, stdout, stderr } = result;
      assert.deepEqual({ exitCode, stdout, stderr }, oracle(box, argvOf(spec)));
    } finally {
      rmSync(box.root, { recursive: true, force: true });
    }
  });
}
