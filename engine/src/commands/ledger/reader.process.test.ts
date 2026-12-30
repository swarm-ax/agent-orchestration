import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { test } from "node:test";

import { ledgerLines } from "./reader.ts";

const NAMES = ["select", "complete", ...Array.from({ length: 23 }, (_, at) => `absent-${at}`)];

/** Lines a text filter could misread; each is valid JSON but the last, which is cut short. */
const AWKWARD = [
  '{"event":"select","n":1}',
  '{ "event" \t: "complete" }',
  '{"event":"usage","note":"select"}',
  '{"event":"usage","nested":{"event":"select"}}',
  '{"event":"usage","event":"select"}',
  '{"event":"select","event":"usage"}',
  '{"note":"event","event":"select"}',
  '{"event":"event","x":["event","complete"]}',
  '{"ev\\u0065nt":"select"}',
  '{"event":"sel\\u0065ct"}',
  '{"event":5,"ref":"select"}',
  '{"ref":"complete"}',
  "",
  "[1]",
  '{"event":"usage","n":2}',
  '{"event":"select"',
];

function within(text: string, run: (path: string) => void): void {
  const home = mkdtempSync(join(tmpdir(), "ledger-reader-"));
  try {
    writeFileSync(join(home, "ledger.jsonl"), text);
    run(join(home, "ledger.jsonl"));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

const eventOf = (line: string): unknown => {
  try {
    return (JSON.parse(line) as { event?: unknown } | null)?.event;
  } catch {
    return undefined;
  }
};

void test("a filtered read yields every line whose event is asked for", () => {
  within(`${AWKWARD.join("\n")}\n{"event":"comp`, (path) => {
    const wanted = new Set<unknown>(NAMES);
    const kept = [...ledgerLines(path, { events: NAMES })].map((line) => line.text);
    for (const line of [...ledgerLines(path)].map((entry) => entry.text))
      if (wanted.has(eventOf(line))) assert.ok(kept.includes(line), line);
    for (const line of [
      '{"event":"usage","note":"select"}',
      '{"ref":"complete"}',
      '{"event":"comp',
    ])
      assert.ok(!kept.includes(line), line);
  });
});

void test("short ledger blocks preserve blank rows and defer on a final carriage return", () => {
  within("", (path) => assert.deepEqual([...ledgerLines(path)], []));
  within("\n\r\nnext", (path) => {
    assert.deepEqual(
      [...ledgerLines(path)].map(({ text }) => text),
      ["", "", "next"],
    );
  });
  within('"event"', (path) => assert.deepEqual([...ledgerLines(path, { events: NAMES })], []));
  within("\r", (path) => {
    const fail = (kind: string, reason: string): never => {
      assert.equal(kind, "defer");
      throw new Error(reason);
    };
    assert.throws(() => [...ledgerLines(path, { fail })], {
      message: "ledger has carriage returns",
    });
  });
});

void test("many event names cost little more than one", () => {
  const usage = JSON.stringify({ event: "usage", note: "x".repeat(900) });
  within(`${usage}\n`.repeat(20_000), (path) => {
    const best = (events: readonly string[]): number =>
      Math.min(
        ...Array.from({ length: 7 }, () => {
          const from = process.hrtime.bigint();
          assert.equal([...ledgerLines(path, { events })].length, 0);
          return Number(process.hrtime.bigint() - from);
        }),
      );
    const one = best(["select"]);
    const many = best(NAMES);
    assert.ok(many < one * 3, `25 names took ${(many / one).toFixed(1)} times one`);
  });
});
