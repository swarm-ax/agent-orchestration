import assert from "node:assert/strict";
import { test } from "node:test";

import { Deferral } from "../commands/shared/result.ts";
import source from "./fixtures/source.json" with { type: "json" };
import { decodeForgeCache } from "./forge-cache.ts";
import { UnsupportedBacklog } from "./identity.ts";
import { datedBacklog, readBacklogLedger, type LedgerSource } from "./ledger-source.ts";
import { backlogMicros } from "./timestamp.ts";

const utf8 = new TextEncoder();
const segments = new Map(
  Object.entries(source.segments).map(([suffix, bytes]) => [suffix, utf8.encode(bytes)]),
);
function ledger(files: ReadonlyMap<string, Uint8Array>): LedgerSource {
  return {
    inventory: () => [...files.keys()].map((suffix) => ({ suffix, revision: suffix })),
    read(suffix) {
      const bytes = files.get(suffix);
      if (bytes === undefined) throw new Error("file missing");
      return bytes;
    },
  };
}

void test("rotated read matches Python through rollup, CR, ignored rows and the active tail", () => {
  const entries = readBacklogLedger(ledger(segments));
  assert.deepEqual(
    entries.map(({ line, row }) => [line, row.event]),
    source.entries,
  );
  assert.deepEqual(
    datedBacklog(entries, source.nowMicros).map(([line, row, when]) => [line, row.event, when]),
    source.dated,
  );
  assert.equal(entries.at(-1)?.row.event, "complete");
  assert.equal(entries[0]?.source.includes('"event":"gate"'), true);
});

void test("renaming the active file mid-read cannot duplicate an observation", () => {
  const files = new Map<string, Uint8Array>([["", utf8.encode('{"event":"gate"}\n')]]);
  let moved = false;
  const original = ledger(files);
  const entries = readBacklogLedger({
    inventory: () => original.inventory(),
    read(suffix) {
      if (!moved) {
        moved = true;
        files.set(".archive-0000000000000001", original.read(""));
        files.set("", utf8.encode('{"event":"friction"}\n'));
      }
      return original.read(suffix);
    },
  });
  assert.deepEqual(
    entries.map(({ line, row }) => [line, row.event]),
    [
      [1, "gate"],
      [2, "friction"],
    ],
  );
});

void test("strict decoding rejects invalid UTF-8 even in lines outside the event set", () => {
  assert.throws(
    () => readBacklogLedger(ledger(new Map([["", Uint8Array.of(255, 10)]]))),
    UnsupportedBacklog,
  );
});

void test("source text keeps numeric spellings and Python-only JSON numbers stop the read", () => {
  const filing = '{"event":"filing","rows":[1.0]}';
  const entries = readBacklogLedger(
    ledger(new Map([["", utf8.encode('{"event":"usage","value":NaN}\n' + filing)]])),
  );
  assert.deepEqual(entries, [{ line: 2, row: { event: "filing", rows: [1] }, source: filing }]);
  assert.throws(
    () => readBacklogLedger(ledger(new Map([["", utf8.encode('{"event":"gate","value":NaN}')]]))),
    UnsupportedBacklog,
  );
});

void test("forge cache matches Python's microsecond filtering, freshness and signature ties", () => {
  const cache = decodeForgeCache(utf8.encode(JSON.stringify(source.cache)), source.nowMicros, 1800);
  assert.deepEqual(cache.states, source.states);
  assert.deepEqual([...cache.activeSignatures], source.activeSignatures);
  assert.deepEqual([...cache.closedSignatures], source.closedSignatures);
  assert.deepEqual(decodeForgeCache(utf8.encode("{"), source.nowMicros, 1800).states, []);
  assert.deepEqual(decodeForgeCache(undefined, source.nowMicros, 1800).states, []);
});

void test("timestamp adapter preserves precision and declares unsupported ISO spellings", () => {
  assert.equal(backlogMicros(source.now), source.nowMicros);
  assert.equal(backlogMicros("2026-12-26T13:00:00.000001+01:00"), source.nowMicros);
  assert.equal(backlogMicros("2026-12-26T12:00:00.000001", true), null);
  assert.equal(backlogMicros("2026-02-30T12:00:00Z"), null);
  assert.throws(() => backlogMicros("2026-W52-6T12:00:00Z"), UnsupportedBacklog);
});

void test("cache signature ownership follows source issue order, even for numeric keys", () => {
  const state = '{"state":"open","ts":"2026-12-26T12:00:00Z","signatures":["a:b:c"]}';
  const bytes = utf8.encode(`{"example/widget":{"20":${state},"3":${state}}}`);
  const cache = decodeForgeCache(bytes, source.nowMicros, 1800);
  assert.deepEqual(
    cache.states.map(({ number }) => number),
    [20, 3],
  );
  assert.deepEqual(cache.activeSignatures.get("a:b:c"), ["example/widget", 20]);
});

void test("ordered sidecars stop backlog collection based on presence alone", () => {
  const raw = utf8.encode('{"_ledger_order":2,"event":"gate"}\n');
  for (const [suffix, contents] of [
    [".usage.jsonl", '{"_ledger_order":1,"event":"usage"}\n'],
    [".usage.jsonl", ""],
    [".usage.jsonl", "  \n"],
    [".order", ""],
    [".order", " \n"],
  ] as const) {
    assert.throws(
      () =>
        readBacklogLedger(
          ledger(
            new Map([
              ["", raw],
              [suffix, utf8.encode(contents)],
            ]),
          ),
        ),
      UnsupportedBacklog,
      suffix,
    );
  }
  const standalone = readBacklogLedger(
    ledger(
      new Map([
        ["", raw],
        [".usage.jsonl.archive-0000000000000001", utf8.encode('{"event":"usage"}\n')],
      ]),
    ),
  );
  assert.deepEqual(
    standalone.map(({ line, row }) => [line, row._ledger_order]),
    [[1, 2]],
  );
  const files = new Map<string, Uint8Array>([["", raw]]);
  const changing = ledger(files);
  assert.throws(
    () =>
      readBacklogLedger({
        inventory: () => changing.inventory(),
        read(suffix) {
          files.set(".usage.jsonl", utf8.encode(""));
          return changing.read(suffix);
        },
      }),
    UnsupportedBacklog,
  );
});

void test("timestamp offsets are applied before microsecond arithmetic at the safe limits", () => {
  const future = "2255-06-06T00:00:00.000001+01:00";
  const now = 9007196400000000;
  assert.equal(backlogMicros(future), now + 1);
  for (const at of ["2255-06-06T00:47:34.740991+01:00", "2255-06-05T22:47:34.740991-01:00"])
    assert.equal(backlogMicros(at), Number.MAX_SAFE_INTEGER);
  for (const at of ["1684-07-28T01:12:25.259009+01:00", "1684-07-27T23:12:25.259009-01:00"])
    assert.equal(backlogMicros(at), Number.MIN_SAFE_INTEGER);
  for (const at of ["2255-06-06T00:47:34.740992+01:00", "1684-07-27T23:12:25.259008-01:00"])
    assert.throws(() => backlogMicros(at), UnsupportedBacklog);
  assert.equal(backlogMicros("1969-12-31 23:59:59,9999999Z"), -1);
  assert.equal(backlogMicros("1970-01-01T00:00:00.000001-00:00"), 1);
  const rows = readBacklogLedger(
    ledger(new Map([["", utf8.encode(`{"event":"gate","ts":"${future}"}`)]])),
  );
  assert.deepEqual(datedBacklog(rows, now), []);
  const cache = utf8.encode(
    `{"example/widget":{"8":{"state":"open","ts":"${future}"},"9":{"state":"closed","ts":"${future}"}}}`,
  );
  assert.deepEqual(
    decodeForgeCache(cache, now, 1800).states.map(({ number, fresh }) => [number, fresh]),
    [[9, false]],
  );
});

void test("unsafe JSON integers are rejected in ledger evidence and defer past Python's digit limit in forge cache", () => {
  for (const integer of ["9007199254740993", "-9007199254740993", "9".repeat(4301)]) {
    const evidence = utf8.encode(`{"event":"gate","value":${integer}}\n`);
    assert.throws(() => readBacklogLedger(ledger(new Map([["", evidence]]))), UnsupportedBacklog);
    const cache = utf8.encode(`{"example/widget":{"8":{"state":"closed","value":${integer}}}}`);
    if (integer.length > 4300)
      assert.throws(() => decodeForgeCache(cache, source.nowMicros, 1800), Deferral);
    else assert.equal(decodeForgeCache(cache, source.nowMicros, 1800).states.length, 1);
  }
  for (const depth of [50_300, 60_000]) {
    const deep = utf8.encode(
      `{"example/widget":{"8":{"state":"closed"}},"d":${"[".repeat(depth)}${"]".repeat(depth)}}`,
    );
    assert.throws(() => decodeForgeCache(deep, source.nowMicros, 1800), Deferral);
  }
});

void test("safe integer boundaries and finite Python float tokens remain readable", () => {
  const label = "9".repeat(4301) + ' "Infinity" [-9007199254740993]';
  const raw = `{"event":"gate","integers":[9007199254740991,-9007199254740991,-0],"floats":[9.007199254740993e15,1e20,-0.0,1e-400],"label":${JSON.stringify(label)}}`;
  const entries = readBacklogLedger(ledger(new Map([["", utf8.encode(raw)]])));
  assert.deepEqual(entries, [
    {
      line: 1,
      source: raw,
      row: {
        event: "gate",
        integers: [Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER, 0],
        floats: [9007199254740992, 1e20, -0, 0],
        label,
      },
    },
  ]);
  const malformed = '{"event":"gate","x":--0}';
  assert.deepEqual(readBacklogLedger(ledger(new Map([["", utf8.encode(malformed)]]))), []);
});

void test("nonfinite JSON floats and excessive nesting defer before keeping evidence", () => {
  for (const value of ["1e309", "[".repeat(1100) + "0" + "]".repeat(1100)]) {
    const raw = utf8.encode(`{"event":"gate","value":${value}}`);
    assert.throws(() => readBacklogLedger(ledger(new Map([["", raw]]))), UnsupportedBacklog);
  }
});
