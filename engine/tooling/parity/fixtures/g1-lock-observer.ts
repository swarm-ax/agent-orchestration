// Preloaded only in the fixture child. Observe successful transactions directly:
// kernel lock polling misses short acquisitions and can hide an optimistic retry.
import { writeFileSync } from "node:fs";
import process from "node:process";
import { DatabaseSync } from "node:sqlite";

import { ReadJournal } from "../../../src/commands/review/entry-e1.ts";

const file = process.env["G1_LOCK"];
if (file === undefined) throw new Error("missing G1_LOCK");
const holds: number[] = [];
let waiting = false;
let start: number | undefined;
let invalidations = 0;
const verify = Function.prototype.call.bind(
  Reflect.get(ReadJournal.prototype, "verifySnapshot"),
) as (journal: ReadJournal, options?: Parameters<ReadJournal["verifySnapshot"]>[0]) => boolean;
ReadJournal.prototype.verifySnapshot = function (options) {
  const ok = verify(this, options);
  if (!ok) invalidations++;
  return ok;
};
const exec = Function.prototype.call.bind(Reflect.get(DatabaseSync.prototype, "exec")) as (
  db: DatabaseSync,
  sql: string,
) => void;
DatabaseSync.prototype.exec = function (sql) {
  if (this.location() !== file) return exec(this, sql);
  if (!waiting) {
    waiting = true;
    writeFileSync(file + ".waiting", "");
  }
  exec(this, sql);
  if (sql === "BEGIN IMMEDIATE") start = globalThis.performance.now();
  else if (start !== undefined && !this.isTransaction) {
    holds.push(globalThis.performance.now() - start);
    start = undefined;
  }
};
process.on("exit", () => writeFileSync(file + ".report", JSON.stringify({ holds, invalidations })));
