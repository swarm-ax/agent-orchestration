// `select` beside other writers: rows appended while it reads, and archives across its retry.
import assert from "node:assert/strict";
import { appendFileSync, existsSync, renameSync, writeFileSync } from "node:fs";
import test from "node:test";

import { settledClock, watchReads } from "../../tooling/parity/ledger-read-watch.ts";
import {
  fixture,
  jsonLine,
  provenRound,
  pythonSelect,
  taken,
  type Box,
} from "../../tooling/parity/select-journal-fixture.ts";
import { cachePathForArchive } from "../host/ledger-cache.ts";
import { resetWrite } from "../slice-router/wrote.ts";
import { runSelect } from "./entry.ts";

const args = [
  ..."--role reviewer --implementer claude-opus-5-5 --complexity standard --risk low".split(" "),
  ..."--ref github.com/acme/orchard#7 --run-id turn-1 --available codex:gpt-6-2-sol".split(" "),
];
const usage = jsonLine({ event: "usage", ts: "2026-03-01T09:00:00+00:00", repo: "orchard" });
const rounds = (from: number, to: number) =>
  Array.from({ length: to - from }, (_, i) => jsonLine(provenRound(from + i))).join("");
const ANCHORS = 2 * 4096;

type Hooks = NonNullable<Box["env"]["selectHooks"]>;
function select(b: Box, hooks: Hooks = {}) {
  resetWrite();
  let reloads = 0;
  const onReload = () => {
    reloads++;
  };
  const result = runSelect(args, { ...b.env, selectHooks: { ...hooks, onReload } });
  if (result.kind !== "handled") throw new Error(`deferred: ${result.reason}`);
  return { reloads, exit: result.exitCode, stdout: result.stdout, stderr: result.stderr };
}
/** Python's answer on the ledger as the change left it. */
function python(b: Box, start: string) {
  const { status: exit, stdout, stderr } = pythonSelect(b, args);
  return taken(b, start, { exit, stdout, stderr });
}

for (const [name, change, reloads, exit] of [
  ["a usage row", usage, 0, 0],
  ["rounds that reach the cap", rounds(1, 3), 1, 3],
] as const)
  void test(`select while ${name} arrives mid-read answers as Python does after it`, () =>
    fixture((b) => {
      const start = usage + rounds(0, 1);
      writeFileSync(b.ledger, start);
      let pending = true;
      const arrive = () => {
        if (!pending) return;
        pending = false;
        appendFileSync(b.ledger, change);
      };
      const { reloads: seen, ...answer } = watchReads(b.ledger, arrive, () => select(b));
      assert.equal(pending, false);
      const native = taken(b, start + change, answer);
      assert.deepEqual(native, python(b, start + change));
      assert.equal(seen, reloads);
      assert.equal(native.exit, exit);
    }));

const padding = usage.repeat(2_000);
/** Runs a call whose first attempt meets `conflict`. Returns the archive bytes of each attempt. */
function retried(b: Box, archive: string, conflict: () => void) {
  const bytes = [0, 0];
  let attempt = 0;
  const beforeLock = (at: number) => {
    if (at === 0) conflict();
    attempt = 1;
  };
  const { reloads, ...answer } = settledClock(() =>
    watchReads(
      archive,
      (n) => {
        bytes[attempt] = (bytes[attempt] ?? 0) + n;
      },
      () => select(b, { beforeLock }),
    ),
  );
  assert.equal(reloads, 1);
  return { bytes, answer };
}

void test("a select retry reads an unchanged archive once, and still saves its summary", () =>
  fixture((b) => {
    const archive = `${b.ledger}.archive-0000000000000001`;
    writeFileSync(archive, padding + rounds(0, 1));
    const start = rounds(1, 2);
    const { bytes, answer } = retried(b, archive, () => appendFileSync(b.ledger, start));
    assert.ok((bytes[0] ?? 0) >= padding.length);
    assert.ok((bytes[1] ?? 0) <= ANCHORS, `the retry read ${bytes[1]} archive bytes`);
    const cache = cachePathForArchive(archive, b.env.env);
    assert.ok(cache !== undefined && existsSync(cache));
    assert.deepEqual(taken(b, start, answer), python(b, start));
  }));

void test("a select retry reads a replaced archive again and holds on its rounds", () =>
  fixture((b) => {
    const archive = `${b.ledger}.archive-0000000000000001`;
    writeFileSync(archive, padding + rounds(0, 1));
    const next = padding + rounds(0, 3);
    const { bytes, answer } = retried(b, archive, () => {
      writeFileSync(`${b.root}/next`, next);
      renameSync(`${b.root}/next`, archive);
    });
    assert.ok((bytes[1] ?? 0) >= next.length);
    assert.equal(answer.exit, 3, answer.stdout);
    assert.deepEqual(taken(b, "", answer), python(b, ""));
  }));
