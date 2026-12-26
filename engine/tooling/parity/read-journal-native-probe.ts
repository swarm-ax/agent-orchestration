// Native scriptc probe for PR-J2a: verifies ReadJournal (readFile + lstat fast path, readDir,
// addCheck, scanLedger delegation, absent->dangling) in a compiled binary without git.
import { mkdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";

import { createReadJournal } from "../../src/commands/review/entry-e1.ts";

const dir = process.argv[2] ?? "/tmp";
const file = join(dir, "assets.yaml");
writeFileSync(file, "version: 1\n");
const plans = join(dir, "plans");
mkdirSync(plans);
writeFileSync(join(plans, "a.md"), "a");
const missing = join(dir, "missing.md");
const ledger = join(dir, "ledger.jsonl");
writeFileSync(ledger, '{"event":"usage"}\n');

// 1. readFile / readDir / scanLedger / addCheck on clean state.
const j = createReadJournal();
const f = j.readFile(file);
if (f.kind !== "file") throw new Error("readFile failed");
if (j.readFile(missing).kind !== "absent") throw new Error("absent failed");
const d = j.readDir(plans);
if (d.kind !== "dir" || d.entries.length !== 1) throw new Error("readDir failed");
j.scanLedger(ledger, (v) => {
  for (const _ of v.readActiveChunks()) {
    // drain
  }
});
let flag = true;
j.addCheck(() => flag);
if (!j.verify()) throw new Error("clean verify failed");
flag = false;
if (j.verify()) throw new Error("addCheck false did not fail verify");

// 2. absent -> dangling symlink fails closed.
flag = true;
symlinkSync(join(dir, "nowhere"), missing);
if (j.verify()) throw new Error("absent->dangling did not fail");
unlinkSync(missing);

// 3. lstat-first fast path: racy (<2s) rehashes, stable (>=3s) skips rehash.
const racyHits: string[] = [];
const jRacy = createReadJournal();
if (jRacy.readFile(file).kind !== "file") throw new Error("racy readFile failed");
if (!jRacy.verify({ onFileRehash: (p) => racyHits.push(p) })) throw new Error("racy verify failed");
if (racyHits.length !== 1) throw new Error(`expected 1 racy rehash, got ${racyHits.length}`);

// ctime cannot be backdated, so wait out the racy window to reach the skip branch.
const until = Date.now() + 3000;
while (Date.now() < until) {
  // spin
}
const stableHits: string[] = [];
const jStable = createReadJournal();
if (jStable.readFile(file).kind !== "file") throw new Error("stable readFile failed");
if (!jStable.verify({ onFileRehash: (p) => stableHits.push(p) }))
  throw new Error("stable verify failed");
if (stableHits.length !== 0) throw new Error(`expected no stable rehash, got ${stableHits.length}`);

process.stdout.write("true\n");
