import assert from "node:assert/strict";
import { test } from "node:test";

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
