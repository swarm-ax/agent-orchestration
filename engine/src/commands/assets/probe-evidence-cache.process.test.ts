import assert from "node:assert/strict";
import {
  appendFileSync,
  lstatSync,
  readFileSync,
  readdirSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import {
  EMPTY_ASSETS,
  NOW,
  checks,
  fixture,
  jsonl,
  native,
  python,
  quarantine,
  snapshot,
  type Fixture,
} from "../../../tooling/process-fixtures/probe-capabilities.fixture.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { rankingLines } from "../ledger/ranking-lines.ts";
import { deferNow } from "../shared/result.ts";

// Route | answered | deferred unchanged | never
// Enabled, matching active/archives | complete, ordered source replay | rewrite required, unknown version/identity/digest | trust cache-only rows
// Disabled | stable rebuild even with stale/unsafe sidecars | existing source guards | open or publish either sidecar
// Fresh | same evidence policy as probe (fresh controls sampling) | cold publication or unadmitted sampling | grant cache bypass
// Concurrent edit | one stable source and sidecar generation | replacement, removal or append while reading | return partial evidence
// Assets | initialized inert fixture | lock initialization or pending edit on a newly admitted route | take a lock in cache admission
const args = ["--capabilities", "--assets", "assets.yaml", "--ledger", "log", "--now", NOW];
const tailCache = "log.selection-cache.json";
const archiveCache = "log.archives.selection-cache.json";
const archive = "log.archive-0000000000000001";
const evidence = jsonl(quarantine());

function unchanged<T>(box: Fixture, run: () => T): T {
  const state = () => ({
    tree: snapshot(box.cwd),
    generations: readdirSync(box.cwd).map((name) => {
      const { ino, mtimeNs, ctimeNs } = lstatSync(join(box.cwd, name), { bigint: true });
      return { name, ino, mtimeNs, ctimeNs };
    }),
  });
  const before = state();
  const answer = run();
  assert.deepEqual(state(), before);
  return answer;
}

function warm(t: TestContext, setup: (box: Fixture) => void): [Fixture, Fixture] {
  const boxes: [Fixture, Fixture] = [fixture(t, EMPTY_ASSETS), fixture(t, EMPTY_ASSETS)];
  for (const box of boxes) {
    box.env.AO_ENGINE = "python";
    box.env.AO_LEDGER_CACHE = "1";
    setup(box);
    const seeded = python(args, box);
    assert.equal(seeded.exitCode, 0, seeded.stderr);
    assert.ok(seeded.stdout.includes("quarantined"), seeded.stdout);
  }
  return boxes;
}

const agree = (oracle: Fixture, engine: Fixture, argv = args) => {
  const expected = unchanged(oracle, () => python(argv, oracle));
  assert.equal(expected.exitCode, 0, expected.stderr);
  assert.deepEqual(
    unchanged(engine, () => native(argv, engine)),
    expected,
  );
  return expected.stdout;
};

void test("a genuine active cache preserves compact, full and fresh capability reports", (t) => {
  const [oracle, engine] = warm(t, ({ cwd }) => {
    const rows = Array.from({ length: 12 }, (_, n) =>
      quarantine(`pool-${String(n).padStart(2, "0")}`),
    ).flat();
    writeFileSync(join(cwd, "log"), jsonl(rows));
  });
  for (const box of [oracle, engine]) delete box.env.AO_LEDGER_CACHE;
  assert.ok(agree(oracle, engine).includes("… 2 more (rerun with --full)"));
  for (const flags of [["--full"], ["--fr", "--full"]]) {
    const report = agree(oracle, engine, [...args, ...flags]);
    assert.ok(report.includes("pool-11 effort quarantined"));
    assert.ok(!report.includes("rerun with --full"));
  }
});

void test("cache hits follow the published archive projection with or without an active tail", (t) => {
  for (const shape of ["archive-only", "rollup-and-tail"]) {
    const [oracle, engine] = warm(t, ({ cwd }) => {
      if (shape === "archive-only") {
        writeFileSync(join(cwd, archive), evidence.replaceAll("\n", "\r"));
      } else {
        const through = "0000000000000001";
        writeFileSync(
          join(cwd, "log.rollup"),
          JSON.stringify({ version: 1, through, sources: {} }),
        );
        writeFileSync(join(cwd, "log.rollup-" + through), evidence);
        writeFileSync(join(cwd, archive), jsonl(quarantine("covered")));
        writeFileSync(join(cwd, "log.archive-0000000000000002"), jsonl(checks(NOW, 1)));
        writeFileSync(join(cwd, "log"), "malformed\r" + jsonl(checks(NOW, 1)));
      }
    });
    const out = agree(oracle, engine);
    assert.ok(out.includes(shape === "archive-only" ? "0/5 consecutive" : "2/5 consecutive"));
    assert.ok(!out.includes("covered"));
  }
});

void test("disabled caches rebuild from the replacement ledger for compact and fresh probe", (t) => {
  const [oracle, engine] = warm(t, ({ cwd }) => writeFileSync(join(cwd, "log"), evidence));
  for (const box of [oracle, engine]) {
    box.env.AO_LEDGER_CACHE = "0";
    writeFileSync(join(box.cwd, "next"), jsonl(quarantine("new-pool")));
    renameSync(join(box.cwd, "next"), join(box.cwd, "log"));
    symlinkSync("missing", join(box.cwd, archiveCache));
  }
  for (const argv of [args, [...args, "--fresh"]]) {
    const out = agree(oracle, engine, argv);
    assert.ok(out.includes("new-pool effort quarantined"));
    assert.ok(!out.includes("pool-a"));
  }
});

void test("an appended, removed or replaced tail hands back before Python's cache refresh", (t) => {
  for (const event of ["append", "remove", "replace"]) {
    const [oracle, engine] = warm(t, ({ cwd }) => writeFileSync(join(cwd, "log"), evidence));
    for (const { cwd } of [oracle, engine]) {
      const path = join(cwd, "log");
      if (event === "append") appendFileSync(path, jsonl(checks(NOW, 5)));
      else if (event === "remove") unlinkSync(path);
      else {
        writeFileSync(path + ".new", jsonl(quarantine("elsewhere")));
        renameSync(path + ".new", path);
      }
    }
    const before = readFileSync(join(oracle.cwd, tailCache));
    const result = python(args, oracle);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.notDeepEqual(readFileSync(join(oracle.cwd, tailCache)), before, event);
    for (const argv of [args, [...args, "--fresh"]])
      assert.equal(unchanged(engine, () => native(argv, engine)).status, "defer", event);
  }
});

void test("a same-size archive rewrite that preserves its Python identity cannot revive old evidence", (t) => {
  const [oracle, engine] = warm(t, ({ cwd }) => {
    const path = join(cwd, archive);
    writeFileSync(path, evidence);
    utimesSync(path, 1_700_000_000, 1_700_000_000);
  });
  for (const { cwd } of [oracle, engine]) {
    const path = join(cwd, archive);
    writeFileSync(path, evidence.replaceAll("pool-a", "pool-b"));
    utimesSync(path, 1_700_000_000, 1_700_000_000);
  }
  const oracleHit = unchanged(oracle, () => python(args, oracle));
  assert.ok(oracleHit.stdout.includes("pool-a effort quarantined"));
  assert.equal(unchanged(engine, () => native(args, engine)).status, "defer");
  for (const box of [oracle, engine]) box.env.AO_LEDGER_CACHE = "0";
  assert.ok(agree(oracle, engine).includes("pool-b effort quarantined"));
});

void test("a same-size archive rewrite from a null to a numeric result invalidates the cache hit", (t) => {
  const original = evidence + jsonl([{ ...checks(NOW, 1)[0], result: null, verified: true }]);
  const rewritten = original.replace('"result":null', '"result":1234');
  const mtime = 1_700_000_000;
  assert.equal(Buffer.byteLength(rewritten), Buffer.byteLength(original));
  const [oracle, engine] = warm(t, ({ cwd }) => {
    const path = join(cwd, archive);
    writeFileSync(path, original);
    utimesSync(path, mtime, mtime);
  });
  assert.ok(agree(oracle, engine).includes("1/5 consecutive verified checks"));

  for (const { cwd } of [oracle, engine]) {
    const path = join(cwd, archive);
    writeFileSync(path, rewritten);
    utimesSync(path, mtime, mtime);
  }
  const cached = unchanged(oracle, () => python(args, oracle));
  assert.equal(cached.exitCode, 0, cached.stderr);
  assert.ok(cached.stdout.includes("1/5 consecutive verified checks"));
  const actual = unchanged(engine, () => native(args, engine));
  assert.equal(actual.status, "defer", JSON.stringify(actual));

  for (const box of [oracle, engine]) box.env.AO_LEDGER_CACHE = "0";
  assert.ok(agree(oracle, engine).includes("0/5 consecutive verified checks"));
});

void test("unknown version, bad digest, packed corruption and due verification defer without effects", (t) => {
  for (const [key, before, after] of [
    ["version", '"[0-9a-f]{64}"', '"unknown"'],
    ["evidence_digest", '"[0-9a-f]{64}"', '"' + "0".repeat(64) + '"'],
    ["shadow_rows", '"[^"]+"', '"broken"'],
    ["reads_since_verification", "0", "31"],
    ["verified_at_ns", "[0-9]+", "0"],
    ["anchor", '"[0-9a-f]{64}"', '"damaged"'],
    ["offset", "[0-9]+", "0"],
  ] as const) {
    const [oracle, engine] = warm(t, ({ cwd }) => writeFileSync(join(cwd, "log"), evidence));
    for (const { cwd } of [oracle, engine]) {
      const path = join(cwd, tailCache);
      const data = readFileSync(path, "utf8");
      const edited = data.replace(
        pythonRegex(`("${key}":)${before}`),
        (_match, prefix: string) => prefix + after,
      );
      assert.notEqual(edited, data);
      writeFileSync(path, edited);
    }
    assert.equal(python(args, oracle).exitCode, 0);
    assert.equal(unchanged(engine, () => native(args, engine)).status, "defer", key);
  }
});

void test("a matching archive cache from a different ledger cannot supply evidence", (t) => {
  const [oracle, engine] = warm(t, ({ cwd }) => writeFileSync(join(cwd, archive), evidence));
  const path = join(engine.cwd, archiveCache);
  writeFileSync(path, readFileSync(join(oracle.cwd, archiveCache)));
  assert.equal(unchanged(engine, () => native(args, engine)).status, "defer");
});

void test("cache admission leaves a missing, empty or unadmitted assets lock alone", (t) => {
  for (const state of ["missing", "empty", "pending edit"]) {
    const [oracle, engine] = warm(t, ({ cwd }) => writeFileSync(join(cwd, "log"), evidence));
    for (const { cwd } of [oracle, engine]) {
      const lock = join(cwd, "assets.yaml.lock.sqlite");
      if (state === "missing") unlinkSync(lock);
      else if (state === "empty") writeFileSync(lock, "");
      else writeFileSync(join(cwd, "assets.yaml"), "");
    }
    const before = snapshot(oracle.cwd);
    assert.equal(python(args, oracle).exitCode, 0);
    assert.notDeepEqual(snapshot(oracle.cwd), before);
    assert.equal(unchanged(engine, () => native(args, engine)).status, "defer");
  }
});

void test("base cache-cold and cache-off reports still answer with stable evidence", (t) => {
  for (const enabled of ["0", "1"]) {
    const box = fixture(t, EMPTY_ASSETS);
    box.env.AO_LEDGER_CACHE = enabled;
    writeFileSync(join(box.cwd, "log"), evidence);
    const result = unchanged(box, () => native(args, box));
    assert.equal(result.status, "handled");
    assert.ok(result.stdout.includes("pool-a effort quarantined"));
  }
});

void test("fresh preserves Python's cold publication boundary", (t) => {
  const argv = [...args, "--fresh"];
  const oracle = fixture(t, EMPTY_ASSETS);
  const engine = fixture(t, EMPTY_ASSETS);
  for (const box of [oracle, engine]) {
    assert.equal(python(args, box).exitCode, 0);
    delete box.env.AO_LEDGER_CACHE;
    writeFileSync(join(box.cwd, "log"), evidence);
  }
  assert.equal(unchanged(engine, () => native(argv, engine)).status, "defer");
  assert.equal(python(argv, oracle).exitCode, 0);
  assert.ok(readFileSync(join(oracle.cwd, tailCache), "utf8").includes('"active":'));
});

void test("sidecar replacement during the ledger scan invalidates only cache-dependent reads", (t) => {
  for (const enabled of [true, false]) {
    const box = fixture(t, EMPTY_ASSETS);
    const path = join(box.cwd, "log");
    writeFileSync(path, evidence);
    const sidecar = join(box.cwd, tailCache);
    writeFileSync(sidecar, "{}");
    const run = () =>
      Array.from(
        rankingLines(path, {
          checkLayout: () => {},
          fail: (_kind, reason) => deferNow(reason),
          ...(enabled
            ? { sidecars: { names: [".selection-cache.json"], prepare: () => undefined } }
            : {}),
          afterRead: () => {
            writeFileSync(sidecar + ".new", "{}");
            renameSync(sidecar + ".new", sidecar);
          },
        }),
      );
    if (enabled) assert.throws(run, pythonRegex("ledger changed"));
    else assert.equal(run().length, quarantine().length);
  }
});
