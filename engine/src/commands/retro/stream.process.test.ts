// `retro-check --release` and `--upstream` on a mature ledger (over 1 MiB, rotated) against
// `orch.py`: the same answer and the same rows in every segment; a deferral writes nothing.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync, rmSync } from "node:fs";
import test from "node:test";

import {
  ARCHIVE,
  BOUND,
  HELD,
  lines,
  LIVE,
  NOW,
  ORACLE,
  port,
  RELEASE,
  sandbox,
  segmentsOf,
  UPSTREAM,
  type Segments,
} from "./stream-helpers.test.ts";

/** Rows of other events, `size` bytes of them or a little more. */
const filler = (size: number): string => {
  const row = lines({ ts: LIVE, event: "note", repo: "demo", text: "x".repeat(1000) });
  return row.repeat(Math.ceil(size / row.length));
};
const OVER = filler(1.2 * 1024 * 1024);

/** `bare`: no assets.yaml beside the ledger. */
type Case = { name: string; argv: string[]; segments: Segments; bare?: boolean };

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
    name: "release of a reservation holding integers",
    argv: RELEASE,
    segments: {
      "ledger.jsonl": HELD.replace("{", `{"n":42,"deep":{"a":[-3,9007199254740991]},`),
    },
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
  // Numbers this writer may spell unlike Python's `repr`, at any depth.
  ...[
    "9007199254740993",
    "1.0",
    "-0.0",
    "-0",
    "0.000001",
    "1e-06",
    "1e+21",
    "1E400",
    "0.5",
    `{"a":[0.000001]}`,
  ].map((literal) => ({
    name: `a reservation holding the number ${literal}`,
    argv: RELEASE,
    segments: { [ARCHIVE]: HELD.replace("{", `{"weight":${literal},`), "ledger.jsonl": "" },
  })),
  {
    name: "a split archive without assets (--upstream)",
    argv: UPSTREAM,
    segments: { [ARCHIVE]: BOUND, "ledger.jsonl": "" },
    bare: true,
  },
  ...["ledger.jsonl.rollup-0000000000000001", "ledger.jsonl.usage.jsonl", "ledger.jsonl.order"].map(
    (name) => ({
      name,
      argv: RELEASE,
      segments: { "ledger.jsonl": HELD + OVER, [name]: "" },
    }),
  ),
];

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
      if (each.bare === true) rmSync(box.assetsPath);
      const before = [readdirSync(box.cfg).sort(), segmentsOf(box.cfg)];
      assert.equal(port(box, each.argv).status, "defer");
      assert.deepEqual([readdirSync(box.cfg).sort(), segmentsOf(box.cfg)], before);
    } finally {
      rmSync(box.root, { recursive: true, force: true });
    }
  });
}
