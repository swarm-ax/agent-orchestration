// `retro-check --release` on a mature ledger (over 1 MiB, rotated, or written meanwhile) against
// `orch.py`: the same answer and the same rows in every segment; a deferral writes nothing.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs, { readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import {
  ARCHIVE,
  HELD,
  LIVE,
  RELEASE,
  lines,
  port,
  python,
  sandbox,
  segmentsOf,
  tree,
  type Box,
  type Segments,
} from "../../../tooling/process-fixtures/retro-release.fixture.ts";
import { PROCESS_HANG_TIMEOUT_MS } from "../../../tooling/process-timeout.fixture.ts";

/** Rows of other events, `size` bytes of them or a little more. */
const filler = (size: number): string => {
  const row = lines({ ts: LIVE, event: "note", repo: "demo", text: "x".repeat(1000) });
  return row.repeat(Math.ceil(size / row.length));
};
const OVER = filler(1.2 * 1024 * 1024);

type Case = { name: string; argv: string[]; segments: Segments };

const answered: Case[] = [
  { name: "release over 1 MiB", argv: RELEASE, segments: { "ledger.jsonl": HELD + OVER } },
  {
    name: "release of an archived reservation",
    argv: RELEASE,
    segments: { [ARCHIVE]: HELD + OVER, "ledger.jsonl": filler(1) },
  },
  {
    name: "release of an archived reservation with no active file",
    argv: RELEASE,
    segments: { [ARCHIVE]: HELD },
  },
  {
    name: "release with no match and no active file",
    argv: RELEASE,
    segments: { [ARCHIVE]: filler(1) },
  },
  { name: "release with no ledger at all", argv: RELEASE, segments: {} },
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
  {
    name: "release of a reservation a filing row holds",
    argv: RELEASE,
    segments: { "ledger.jsonl": HELD.replace('"dispatch"', '"filing"') },
  },
  {
    name: "release of an already released reservation Python alone could rewrite",
    argv: RELEASE,
    segments: {
      "ledger.jsonl": HELD.replace('"reserved"', '"released"').replace("{", '{"weight":1.0,'),
    },
  },
  {
    name: "release beside another event's NaN row",
    argv: RELEASE,
    segments: {
      "ledger.jsonl":
        HELD + lines({ ts: LIVE, event: "friction", repo: "demo" }).replace("}", ',"n":NaN}'),
    },
  },
];

const deferred: Case[] = [
  // Python cannot hash these, or keys `1` apart from `"1"`.
  ...[
    ['"reserved"', '["reserved"]'],
    ['"claim":"c-1"', '"claim":"c-1","signature":1'],
  ].map(([from, to]) => ({
    name: `a reservation holding ${String(to)}`,
    argv: RELEASE,
    segments: { "ledger.jsonl": HELD.replace(String(from), String(to)) },
  })),
  ...[
    ["a bare carriage return", HELD + '{"event":"note"}\r{}\n'],
    ["bytes that are not UTF-8", Buffer.concat([Buffer.from(HELD), Buffer.from([0xff])])],
    ["a row only Python decodes", HELD + '{"event":"dispatch","n":NaN}\n'],
    ["a row nested past 200 brackets", HELD + HELD.replace("c-1", "[".repeat(200))],
  ].map(([name, ledger]) => ({
    name: `${String(name)} in an archive`,
    argv: RELEASE,
    segments: { [ARCHIVE]: ledger as string | Buffer, "ledger.jsonl": "" },
  })),
  {
    name: "a rounded integer in the matched reservation",
    argv: RELEASE,
    segments: { "ledger.jsonl": HELD.replace("{", '{"n":9007199254740993,') },
  },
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
      const { exitCode, stdout, stderr } = result;
      assert.deepEqual({ exitCode, stdout, stderr }, python(real, each.argv));
      assert.deepEqual(segmentsOf(mine.cfg), segmentsOf(real.cfg));
      assert.deepEqual(readdirSync(mine.cfg).sort(), readdirSync(real.cfg).sort());
    } finally {
      for (const box of [mine, real]) rmSync(box.root, { recursive: true, force: true });
    }
  });
}

for (const each of deferred) {
  void test(`defers without a write: ${each.name}`, () => {
    const box = sandbox(each.segments);
    try {
      const before = tree(box.cfg);
      assert.equal(port(box, each.argv).status, "defer");
      assert.deepEqual(tree(box.cfg), before);
    } finally {
      rmSync(box.root, { recursive: true, force: true });
    }
  });
}

// `resolve` would rewrite these into the ledger Python cannot open.
for (const path of ["ledger.jsonl/", "ledger.jsonl/.", "missing/../ledger.jsonl"])
  void test(`defers without a write: --ledger ${path}`, () => {
    const box = sandbox({ "ledger.jsonl": HELD });
    try {
      const argv = [...RELEASE, "--ledger", `${box.cfg}/${path}`];
      const before = tree(box.cfg);
      assert.equal(port(box, argv).status, "defer");
      assert.deepEqual(tree(box.cfg), before);
    } finally {
      rmSync(box.root, { recursive: true, force: true });
    }
  });

/** Every value Python reads as false, spelled as a ledger holds it. */
const EMPTY = ["[]", "{}", '""', "0", "0.0", "null", "false"];
/** The fields of a reservation that decide a release, and those that decide its rewrite. */
const FIELDS = ["reservation_state", "signature", "claim", "ref", "expires_at", "ts"].concat([
  "repo",
  "event",
  "ref_identity",
  "component",
  "idempotency_key",
]);

for (const field of FIELDS)
  void test(`an empty ${field} matches orch.py or defers without a write`, () => {
    for (const value of EMPTY) {
      const row = JSON.stringify({ ...JSON.parse(HELD), [field]: "@" }).replace('"@"', value);
      for (const argv of [RELEASE, [...RELEASE, "--signature", "a:b:c"]]) {
        const [mine, real] = [
          sandbox({ "ledger.jsonl": row + "\n" }),
          sandbox({ "ledger.jsonl": row + "\n" }),
        ];
        try {
          const result = port(mine, argv);
          const label = `${field}=${value} ${argv.join(" ")}`;
          if (result.status === "defer") {
            assert.deepEqual(segmentsOf(mine.cfg), [row + "\n"], label);
            continue;
          }
          const { exitCode, stdout, stderr } = result;
          assert.deepEqual({ exitCode, stdout, stderr }, python(real, argv), label);
          assert.deepEqual(segmentsOf(mine.cfg), segmentsOf(real.cfg), label);
        } finally {
          for (const box of [mine, real]) rmSync(box.root, { recursive: true, force: true });
        }
      }
    }
  });

// Another writer acting while the release reads.

/** Runs `act` once, inside the first listing of the ledger folder. */
function during(t: TestContext, box: Box, act: () => void): () => boolean {
  const folder = fs.realpathSync(box.cfg);
  const list = fs.readdirSync;
  let done = false;
  t.mock.method(fs, "readdirSync", (...args: Parameters<typeof list>) => {
    if (!done && args[0] === folder) {
      done = true;
      act();
    }
    return list(...args);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    fs.rmSync(box.root, { recursive: true, force: true });
  });
  return () => done;
}

function rotate(box: Box): void {
  renameSync(`${box.cfg}/ledger.jsonl`, `${box.cfg}/${ARCHIVE}`);
  writeFileSync(`${box.cfg}/ledger.jsonl`, "");
}

// A writer that rotates the ledger does not hold the retro lock.
void test("a rotation between opening the ledger and listing it is read again", (t) => {
  const box = sandbox({ "ledger.jsonl": HELD });
  const ran = during(t, box, () => rotate(box));
  const result = port(box, RELEASE);
  assert.ok(ran(), "nothing rotated");
  assert.ok(result.status === "handled", result.status === "defer" ? result.reason : "");
  const real = sandbox({ [ARCHIVE]: HELD, "ledger.jsonl": "" });
  t.after(() => rmSync(real.root, { recursive: true, force: true }));
  const { exitCode, stdout, stderr } = result;
  assert.deepEqual({ exitCode, stdout, stderr }, python(real, RELEASE));
  assert.deepEqual(segmentsOf(box.cfg), segmentsOf(real.cfg));
});

// Retried in a loop: each attempt closes its descriptor before the next one opens.
void test("35 rotations in a row complete under 48 descriptors", (t) => {
  const box = sandbox({ "ledger.jsonl": HELD });
  t.after(() => fs.rmSync(box.root, { recursive: true, force: true }));
  const reader = join(import.meta.dirname, "../ledger/reader.ts");
  const script = `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const folder = fs.realpathSync(${JSON.stringify(box.cfg)});
    const ledger = folder + "/ledger.jsonl";
    const list = fs.readdirSync;
    let left = 35;
    fs.readdirSync = (...args) => {
      if (args[0] === folder && left > 0) {
        fs.renameSync(ledger, ledger + ".archive-" + String(left--).padStart(16, "0"));
        fs.writeFileSync(ledger, "");
      }
      return list(...args);
    };
    syncBuiltinESMExports();
    const { ledgerLines } = await import(${JSON.stringify(reader)});
    const lines = [...ledgerLines(ledger, { follow: true })];
    console.log(left, lines.length);
  `;
  const run = spawnSync(
    "bash",
    ["-c", 'ulimit -n 48 && exec "$0" --input-type=module -e "$1"', process.execPath, script],
    { encoding: "utf8", timeout: PROCESS_HANG_TIMEOUT_MS },
  );
  assert.equal(run.stdout, "0 1\n", run.stderr);
});
