// `retro-check --release` and `--upstream` on a mature ledger (over 1 MiB, rotated) against
// `orch.py`: the same answer and the same rows in every segment; a deferral writes nothing.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { pythonRegex } from "../../parity/regex.ts";
import { runRetroUpstream } from "./entry.ts";

const SKILL = join(import.meta.dirname, "../../../../skills/agent-orchestration");
const ORACLE = join(SKILL, "scripts/orch.py");
const VERSION = pythonRegex(String.raw`version: *"([0-9.]+)"`).exec(
  readFileSync(join(SKILL, "SKILL.md"), "utf8"),
)?.[1];
const KEY = pythonRegex(String.raw`("idempotency_key": ?")[0-9a-f]{32}`, "g");
const NOW = "2026-12-20T12:00:00-05:00";
const LIVE = "2026-12-20T11:00:00-05:00";
const TRACKER = "https://github.com/team/demo/issues/12";
const RELEASE = ["--repo", "demo", "--dispatch", "12", "--claim", "c-1", "--release"];
const UPSTREAM =
  `--repo demo --claim c-1 --upstream ${TRACKER} --target-repo maintainers/sample`.split(" ");
const ARCHIVE = "ledger.jsonl.archive-0000000000000001";

const lines = (...rows: object[]): string => rows.map((row) => JSON.stringify(row) + "\n").join("");
const HELD = lines({
  ts: LIVE,
  event: "dispatch",
  repo: "demo",
  ref: "12",
  claim: "c-1",
  reservation_state: "reserved",
  expires_at: "2026-12-20T13:00:00-05:00",
});
const BOUND = lines(
  { ts: LIVE, event: "retro", phase: "start", repo: "demo", claim: "c-1" },
  { ts: LIVE, event: "filing", repo: "demo", claim: "c-1", ref: "g", issue: "#12" },
);
/** Rows of other events, `size` bytes of them or a little more. */
const filler = (size: number): string => {
  const row = lines({ ts: LIVE, event: "note", repo: "demo", text: "x".repeat(1000) });
  return row.repeat(Math.ceil(size / row.length));
};
const OVER = filler(1.2 * 1024 * 1024);

type Segments = Record<string, string | Buffer>;
type Case = { name: string; argv: string[]; segments: Segments };

const answered: Case[] = [
  { name: "release over 1 MiB", argv: RELEASE, segments: { "ledger.jsonl": HELD + OVER } },
  {
    name: "release of an archived reservation",
    argv: RELEASE,
    segments: { [ARCHIVE]: HELD + OVER, "ledger.jsonl": filler(1) },
  },
  {
    name: "release that the active file supersedes",
    argv: RELEASE,
    segments: {
      [ARCHIVE]: HELD,
      "ledger.jsonl": HELD.replace('"reserved"', '"released"'),
    },
  },
  {
    name: "release with no match beside an archive",
    argv: RELEASE,
    segments: { [ARCHIVE]: OVER, "ledger.jsonl": "" },
  },
  {
    name: "release that rotates",
    argv: RELEASE,
    segments: { "ledger.jsonl": HELD + filler(2.1 * 1024 * 1024) },
  },
  {
    name: "release with CRLF rows",
    argv: RELEASE,
    segments: { "ledger.jsonl": HELD.replaceAll("\n", "\r\n") },
  },
  { name: "upstream over 1 MiB", argv: UPSTREAM, segments: { "ledger.jsonl": OVER + BOUND } },
  {
    name: "upstream of an archived retro",
    argv: UPSTREAM,
    segments: { [ARCHIVE]: BOUND + OVER, "ledger.jsonl": filler(1) },
  },
  {
    name: "upstream of an archived, then completed retro",
    argv: UPSTREAM,
    segments: {
      [ARCHIVE]: BOUND,
      "ledger.jsonl": lines({ ts: LIVE, event: "retro", repo: "demo", claim: "c-1" }),
    },
  },
];

const deferred: Case[] = [
  ...[
    ["a bare carriage return", HELD + BOUND + '{"event":"note"}\r{}\n'],
    ["bytes that are not UTF-8", Buffer.concat([Buffer.from(HELD + BOUND), Buffer.from([0xff])])],
    [
      "a row only Python decodes",
      HELD + BOUND + '{"event":"dispatch","n":NaN}\n{"event":"filing","n":NaN}\n',
    ],
  ].flatMap(([name, ledger]) =>
    [RELEASE, UPSTREAM].map((argv) => ({
      name: `${String(name)} in an archive (${String(argv.at(-1))})`,
      argv,
      segments: { [ARCHIVE]: ledger as string | Buffer, "ledger.jsonl": "" },
    })),
  ),
  ...["ledger.jsonl.rollup-0000000000000001", "ledger.jsonl.usage.jsonl", "ledger.jsonl.order"].map(
    (name) => ({
      name,
      argv: RELEASE,
      segments: { "ledger.jsonl": HELD + OVER, [name]: "" },
    }),
  ),
];

/** One sandbox with assets, so both engines take the configured-host route. */
function sandbox(segments: Segments) {
  const root = mkdtempSync(join(tmpdir(), "retro-stream-"));
  const cfg = join(root, "cfg");
  const work = join(root, "work");
  const state = join(root, "state/agent-orchestration");
  for (const dir of [cfg, work, state]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(state, "host-id"), "0123456789abcdef0123456789abcdef\n", { mode: 0o600 });
  const assetsPath = join(cfg, "assets.yaml");
  writeFileSync(assetsPath, "providers: []\n");
  for (const [name, content] of Object.entries(segments)) writeFileSync(join(cfg, name), content);
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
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

/** Every ledger segment, with the writer's random key masked. */
const segmentsOf = (cfg: string): string[] =>
  readdirSync(cfg)
    .filter((name) => name === "ledger.jsonl" || name.startsWith("ledger.jsonl.archive-"))
    .sort()
    .map((name) => readFileSync(join(cfg, name), "latin1").replaceAll(KEY, "$1<key>"));

const port = (box: ReturnType<typeof sandbox>, argv: string[]) =>
  runRetroUpstream("retro-check", [...argv, "--now", NOW], {
    cwd: box.work,
    assetsPath: box.assetsPath,
    env: box.env,
    skillVersion: VERSION,
  });

for (const each of answered) {
  void test(`matches: ${each.name}`, () => {
    const [mine, real] = [sandbox(each.segments), sandbox(each.segments)];
    try {
      const result = port(mine, each.argv);
      assert.ok(result.status === "handled", result.status === "defer" ? result.reason : "");
      const run = spawnSync("python3", [ORACLE, "retro-check", ...each.argv, "--now", NOW], {
        cwd: real.work,
        env: real.env,
        encoding: "utf8",
        timeout: 60_000,
      });
      assert.deepEqual(
        { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr },
        { exitCode: run.status, stdout: run.stdout, stderr: run.stderr },
      );
      assert.deepEqual(segmentsOf(mine.cfg), segmentsOf(real.cfg));
    } finally {
      for (const box of [mine, real]) rmSync(box.root, { recursive: true, force: true });
    }
  });
}

for (const each of deferred) {
  void test(`defers without a write: ${each.name}`, () => {
    const box = sandbox(each.segments);
    try {
      const before = [readdirSync(box.cfg).sort(), segmentsOf(box.cfg)];
      assert.equal(port(box, each.argv).status, "defer");
      assert.deepEqual([readdirSync(box.cfg).sort(), segmentsOf(box.cfg)], before);
    } finally {
      rmSync(box.root, { recursive: true, force: true });
    }
  });
}
