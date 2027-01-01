import assert from "node:assert/strict";
import {
  writeFileSync,
  symlinkSync,
  renameSync,
  appendFileSync,
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
} from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import {
  NOW,
  EMPTY_ASSETS,
  fixture,
  snapshot,
  native,
  python,
  quarantine,
  jsonl,
  checks,
  type Fixture,
} from "../../../tooling/process-fixtures/probe-capabilities.fixture.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { rankingLines } from "../ledger/ranking-lines.ts";
import { deferNow } from "../shared/result.ts";
import { runProbeCapabilities } from "./entry.ts";

// Route | answered | deferred unchanged | never
// Single, fallback, numbered, published rollup | ordered evidence | unstable, unsafe, oversized | replay covered rows
// CR, malformed or non-object rows | skip as ranking_rows | unsupported JSON values | drop later evidence
// Failed strict read | restore-access advisory | pending work | partial report or speculative assets edit
// Split preference or marker | migration refusal | unknown layout type | lock, sample or write
// Direct cache-off query | ignore cache | cache admission stays separate | create or update cache
const args = ["--capabilities", "--assets", "assets.yaml", "--ledger", "log", "--now", NOW];
const through = "0000000000000002";
const index = JSON.stringify({ version: 1, through, sources: {} });
function differential(t: TestContext, setup: (box: Fixture) => void, pattern: string, argv = args) {
  const oracle = fixture(t, EMPTY_ASSETS);
  const engine = fixture(t, EMPTY_ASSETS);
  // Start both from an initialized assets lock, independent of the evidence trace.
  for (const box of [oracle, engine]) assert.equal(python(args, box).exitCode, 0);
  setup(oracle);
  setup(engine);
  const before = snapshot(oracle.cwd);
  const result = python(argv, oracle);
  assert.deepEqual(snapshot(oracle.cwd), before);
  assert.equal(result.exitCode, 0);
  assert.match(result.stdout, pythonRegex(pattern));
  assert.deepEqual(native(argv, engine), result);
}
void test("published rollup excludes old segments and preserves later evidence across CR and damaged rows", (t) => {
  differential(
    t,
    ({ cwd }) => {
      const path = join(cwd, "log");
      writeFileSync(path + ".rollup", index);
      writeFileSync(path + ".rollup-" + through, jsonl(quarantine()).replaceAll("\n", "\r"));
      writeFileSync(path + ".archive-" + through, jsonl(checks(NOW, 5)));
      writeFileSync(
        path + ".archive-0000000000000003",
        '{"event":"failure",}\r\nnull\r[]\r' + jsonl(checks(NOW, 1)),
      );
      writeFileSync(path, "not JSON\r" + jsonl(checks(NOW, 1)).trimEnd());
      writeFileSync(path + ".selection-cache.json", "{}");
    },
    "2/5 consecutive verified checks",
    [...args, "--available", "work:m"],
  );
});
void test("fallback layout reads single history despite malformed and non-object records", (t) => {
  differential(
    t,
    ({ cwd }) => {
      writeFileSync(
        join(cwd, "assets.yaml"),
        EMPTY_ASSETS + "preferences:\n  ledger:\n    layout: daily\n",
      );
      writeFileSync(join(cwd, "log"), "not JSON\n[]\n" + jsonl(quarantine()));
    },
    "effort quarantined",
  );
});
void test("a broken published index or missing bundle yields only the strict advisory", (t) => {
  for (const data of ["{", "{}", index])
    differential(
      t,
      ({ cwd }) => {
        writeFileSync(join(cwd, "log.rollup"), data);
        writeFileSync(join(cwd, "log"), jsonl(quarantine()));
      },
      "^advisory: restore read access",
    );
});
void test("an unrelated .split file leaves capability evidence readable", (t) => {
  differential(
    t,
    ({ cwd }) => {
      writeFileSync(join(cwd, "log"), jsonl(quarantine()));
      writeFileSync(join(cwd, "log.split"), "unrelated\n");
    },
    "effort quarantined",
  );
});
void test("a ledger directory without search bits follows Python's strict read", (t) => {
  const advisory = "^advisory: restore read access to the ledger and rerun probe --capabilities";
  // Root may still traverse the directory and observe that there is no ledger.
  const outcome =
    process.geteuid?.() === 0 ? `${advisory}|^action: no provider was probed` : advisory;
  const directories: string[] = [];
  try {
    differential(
      t,
      ({ cwd }) => {
        const dir = join(cwd, "d");
        mkdirSync(dir, { mode: 0o600 });
        directories.push(dir);
      },
      outcome,
      args.map((arg) => (arg === "log" ? "d/log" : arg)),
    );
  } finally {
    for (const dir of directories) chmodSync(dir, 0o700);
  }
});
void test("retired storage refuses before reading the ledger or creating locks", (t) => {
  for (const marker of ["", ".order", ".usage.jsonl"]) {
    const box = fixture(
      t,
      EMPTY_ASSETS + (marker ? "" : "preferences:\n  ledger:\n    layout: split\n"),
    );
    const path = join(box.cwd, "log");
    if (marker) writeFileSync(path + marker, "");
    symlinkSync("missing", path);
    for (const extra of [[], ["--available", "work:m"]]) {
      const result = native([...args, ...extra], box);
      assert.equal(result.status, "handled");
      assert.equal(result.exitCode, 1);
      assert.ok(result.stdout.includes("set preferences.ledger.layout to single"));
      assert.ok(result.stdout.includes(path + ".order"));
      assert.equal(result.stderr, "");
    }
  }
});
void test("unsafe or incomplete reads with pending edits do not commit", (t) => {
  for (const suffix of [".rollup.pending", ".archive-0000000000000001"]) {
    const box = fixture(t, "");
    const path = join(box.cwd, "log");
    if (suffix.startsWith(".archive")) symlinkSync("missing", path + suffix);
    else writeFileSync(path + suffix, Buffer.from([255]));
    assert.equal(native(args, box).status, "defer", suffix);
  }
});

void test("recoverable encoding errors with pending edits save assets and match Python", (t) => {
  const layout = (cwd: string) =>
    readdirSync(cwd)
      .sort()
      .map((name) => {
        const full = join(cwd, name);
        const mode = lstatSync(full).mode & 0o777;
        return [name, mode, name.endsWith(".lock.sqlite") ? "sqlite" : readFileSync(full)];
      });
  for (const suffix of [".rollup", ""]) {
    const oracle = fixture(t, "");
    const engine = fixture(t, "");
    for (const box of [oracle, engine])
      writeFileSync(join(box.cwd, "log" + suffix), Buffer.from([255]));
    const expected = python(args, oracle);
    assert.equal(expected.exitCode, 0, expected.stderr);
    assert.match(expected.stdout, pythonRegex("^advisory: restore read access"));
    const actual = runProbeCapabilities(args, engine);
    assert.deepEqual(actual, expected, suffix);
    assert.deepEqual(layout(engine.cwd), layout(oracle.cwd), suffix);
  }
});

void test("a changed generation under an unchanged name invalidates the entire read", (t) => {
  for (const suffix of ["", ".archive-0000000000000003", ".rollup", ".rollup-" + through]) {
    const box = fixture(t, EMPTY_ASSETS);
    const path = join(box.cwd, "log");
    writeFileSync(path + ".rollup", index);
    writeFileSync(path + ".rollup-" + through, jsonl(quarantine()));
    writeFileSync(path + ".archive-0000000000000003", "{}");
    writeFileSync(path, "{}");
    const afterRead = () => {
      if (!suffix) appendFileSync(path, "\n");
      else {
        writeFileSync(path + ".new", suffix === ".rollup" ? index : "{}");
        renameSync(path + ".new", path + suffix);
      }
    };
    assert.throws(
      () =>
        Array.from(
          rankingLines(path, {
            afterRead,
            checkLayout: () => {},
            fail: (_kind, reason) => deferNow(reason),
          }),
        ),
      pythonRegex("ledger changed"),
    );
  }
});

void test("incomplete rollups, excessive nesting and oversized indexes cannot produce a clean report", (t) => {
  for (const shape of ["truncated", "deep", "large"]) {
    const box = fixture(t, EMPTY_ASSETS);
    const path = join(box.cwd, "log");
    if (shape === "deep")
      writeFileSync(path, '{"ignored":' + "[".repeat(1100) + "0" + "]".repeat(1100) + "}");
    else {
      writeFileSync(
        path + ".rollup",
        shape === "large"
          ? " ".repeat(1024 * 1024 + 1)
          : JSON.stringify({ version: 1, through, sources: {}, data: [1, 2, 100] }),
      );
      writeFileSync(path + ".rollup-" + through, "");
    }
    assert.equal(native(args, box).status, "defer", shape);
  }
});

void test("late decode failure discards the entire provisional report", (t) => {
  differential(
    t,
    ({ cwd }) => {
      writeFileSync(join(cwd, "log.archive-" + through), jsonl(quarantine()));
      writeFileSync(join(cwd, "log"), Buffer.from([255]));
    },
    "^advisory: restore read access",
  );
});
