import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { appendFileSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { TestContext } from "node:test";

import type { Manifest } from "../../src/index-store/cursor.ts";
import { BOOT, withHelper, type Box, type Helper } from "./projection-recovery-wire.ts";

export const SETTINGS = { timeout: 4000, min: 50, max: 500 };
export const ARCHIVE = ".archive-0000000000000001";
export const ROLLUP = ".rollup-0000000000000001";
export const USAGE = ".usage.jsonl";
export const ORDER = ".order";

export function sandbox(t: TestContext): Box {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "projection-recovery-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ledger = join(root, "ledger");
  const cache = join(root, "cache");
  mkdirSync(cache, { mode: 0o700 });
  return { ledger, cache };
}

export function manifest(box: Box, suffixes = ["", USAGE, ORDER]): Manifest {
  return suffixes.flatMap((suffix) => {
    const stat = lstatSync(box.ledger + suffix, { bigint: true, throwIfNoEntry: false });
    return stat
      ? [
          {
            suffix,
            dev: String(stat.dev),
            ino: String(stat.ino),
            size: Number(stat.size),
            stamp: `${stat.mtimeNs}:${stat.ctimeNs}`,
          },
        ]
      : [];
  });
}

export function jsonLine(row: object): string {
  return JSON.stringify(row) + "\n";
}

export function identity(key: string): { kind: string; key: string } {
  return { kind: "identity", key };
}

export function seed(box: Box, key = "seed"): void {
  appendFileSync(box.ledger, jsonLine({ idempotency_key: key }));
}

export async function expectOp(helper: Helper, op: string): Promise<Record<string, unknown>> {
  const reply = await helper.receive();
  assert.equal(reply.op, op, JSON.stringify(reply).slice(0, 320));
  return reply;
}

export function sendBuild(helper: Helper, generation: string): void {
  helper.send({ op: "build", generation, settings: SETTINGS });
}

export async function snapshot(helper: Helper, files: Manifest): Promise<void> {
  await expectOp(helper, "elected");
  helper.send({ op: "snapshot", files });
}

export async function validate(helper: Helper, box: Box, suffixes?: string[]): Promise<void> {
  await expectOp(helper, "lock");
  helper.send({ op: "validate", files: manifest(box, suffixes) });
}

export async function acknowledge(helper: Helper, generation: string, boot = BOOT): Promise<void> {
  assert.deepEqual(await expectOp(helper, "ready"), { op: "ready", boot, generation });
  helper.send({ op: "published" });
  await expectOp(helper, "done");
}

export async function build(box: Box, suffixes?: string[]): Promise<string> {
  const generation = randomUUID().replaceAll("-", "");
  await withHelper(box, async (helper) => {
    sendBuild(helper, generation);
    await snapshot(helper, manifest(box, suffixes));
    await validate(helper, box, suffixes);
    await acknowledge(helper, generation);
  });
  return generation;
}

export function prepare(
  helper: Helper,
  box: Box,
  generation: string,
  predicate: object,
  suffixes?: string[],
  timeout = SETTINGS.timeout,
): void {
  helper.send({
    op: "prepare",
    generation,
    settings: { ...SETTINGS, timeout },
    boot: BOOT,
    files: manifest(box, suffixes),
    query: predicate,
  });
}

export async function query(
  box: Box,
  generation: string,
  predicate: object,
  suffixes?: string[],
): Promise<Record<string, unknown>> {
  return withHelper(box, async (helper) => {
    prepare(helper, box, generation, predicate, suffixes);
    const result = await expectOp(helper, "candidates");
    assert.equal(result.generation, generation);
    helper.send({ op: "cancel" });
    await expectOp(helper, "done");
    return result;
  });
}

export function dbPath(box: Box, generation: string): string {
  return join(box.cache, generation + ".sqlite");
}

export function checkIntegrity(path: string): void {
  using db = new DatabaseSync(path, { readOnly: true });
  const checks = db.prepare("PRAGMA integrity_check").all();
  assert.deepEqual(
    checks.map((row) => row.integrity_check),
    ["ok"],
    path,
  );
}

export function mutate(path: string, sql: string): void {
  using db = new DatabaseSync(path);
  db.exec(sql);
}

export async function rejected(
  box: Box,
  generation: string,
  op: string,
  reason?: string,
  suffixes?: string[],
): Promise<Record<string, unknown>> {
  return withHelper(box, async (helper) => {
    prepare(helper, box, generation, identity("seed"), suffixes);
    const reply = await expectOp(helper, op);
    if (reason !== undefined) assertReason(reply, reason);
    return reply;
  });
}

export function assertReason(reply: Record<string, unknown>, expected: string): void {
  assert.equal(typeof reply.reason, "string");
  assert.ok(String(reply.reason).includes(expected), JSON.stringify(reply));
}
