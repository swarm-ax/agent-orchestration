// Native scriptc probe for PR-J1: verifies normStamp / sameStamp / unaffectedTail and
// createLedgerRecorder (scanLedger / verify) in a real compiled binary.
// (`select --run-id` with existing ledger + bigint stamps is verified in the compiled `orch`
// binary via `AO_TEST_NATIVE_BIN` in `read-journal-ledger-native.process.test.ts`.)
import { Buffer } from "node:buffer";
import {
  appendFileSync,
  closeSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import process from "node:process";

import {
  captureLedgerRevision,
  createInvalidates,
  createLedgerRecorder,
  INVALID_STAMP,
  sameStamp,
  segmentStamp,
  unaffectedTail,
} from "../../src/commands/review/entry-e1.ts";

const dir = process.argv[2] ?? "/tmp";

// tail-guard normStamp / sameStamp / unaffectedTail + ledger-scan (L1, L6, L13, L16, L18).
const ledger = join(dir, "scan-ledger.jsonl");
const inv = createInvalidates({
  targetRepos: ["orchard"],
  targetRefs: ["github.com/acme/orchard#7"],
});
writeFileSync(ledger, '{"event":"usage","n":1}\n');
const rev1 = captureLedgerRevision(ledger);
if (!sameStamp(rev1[0]?.[1] ?? null, rev1[0]?.[1] ?? null)) throw new Error("sameStamp failed");
if (sameStamp(INVALID_STAMP, INVALID_STAMP)) throw new Error("INVALID_STAMP matched itself");
appendFileSync(ledger, '{"event":"usage","n":2}\n');
if (!unaffectedTail(rev1, captureLedgerRevision(ledger), ledger, inv))
  throw new Error("unaffectedTail failed");

const rOk = createLedgerRecorder();
const seen = rOk.scanLedger(ledger, (v) => {
  const parts: Buffer[] = [];
  for (const c of v.readActiveChunks()) parts.push(Buffer.from(c));
  return Buffer.concat(parts).toString("utf8");
});
if (!seen.includes('"n":2')) throw new Error("scanLedger read mismatch");
appendFileSync(ledger, '{"event":"usage","n":3}\n');
if (!rOk.verify({ invalidates: inv })) throw new Error("L16 native verify failed");

const rMid = createLedgerRecorder();
rMid.scanLedger(ledger, (v) => {
  for (const _ of v.readActiveChunks()) appendFileSync(ledger, '{"event":"usage","n":4}\n');
});
if (!rMid.verify({ invalidates: inv })) throw new Error("append during scan: native verify failed");
const long = join(dir, "long-ledger.jsonl");
writeFileSync(long, '{"event":"usage","n":1}\n'.repeat(100_000));
for (const relevant of [false, true]) {
  const rLong = createLedgerRecorder();
  rLong.scanLedger(long, (v) => {
    for (const _ of v.readActiveChunks()) {
      // drain
    }
  });
  const row = relevant ? "review-cap" : "usage";
  appendFileSync(long, `{"event":"${row}","repo":"orchard","ref":"github.com/acme/orchard#7"}\n`);
  if (rLong.verify({ invalidates: inv }) === relevant)
    throw new Error(`full prefix: native verify answered ${relevant} for ${row}`);
}
const rLongRew = createLedgerRecorder();
rLongRew.scanLedger(long, (v) => {
  for (const _ of v.readActiveChunks()) continue;
});
const fdLong = openSync(long, "r+");
writeSync(fdLong, Buffer.from("9"), 0, 1, 4096 + 100);
closeSync(fdLong);
appendFileSync(long, '{"event":"usage","n":6}\n');
if (rLongRew.verify({ invalidates: inv }))
  throw new Error("full prefix: native verify failed to reject rewrite outside sampled windows");

const fd = openSync(ledger, "r+");
ftruncateSync(fd, 0);
closeSync(fd);
if (rOk.verify({ invalidates: inv })) throw new Error("L1 native failed to reject");

writeFileSync(ledger, '{"event":"usage","pad":"aaaaaaaaaa"}\n');
const rRew = createLedgerRecorder();
rRew.scanLedger(ledger, (v) => {
  for (const _ of v.readActiveChunks()) {
    // drain
  }
});
const fd2 = openSync(ledger, "r+");
writeSync(fd2, Buffer.from('{"event":"usage","pad":"bbbbbbbbbb"}\n'), 0, 37, 0);
closeSync(fd2);
appendFileSync(ledger, '{"event":"usage","n":5}\n');
if (rRew.verify({ invalidates: inv })) throw new Error("L6 native failed to reject");

const nested = join(dir, "nope", "ledger.jsonl");
const rMiss = createLedgerRecorder();
rMiss.scanLedger(nested, (v) => {
  for (const _ of v.readActiveChunks()) {
    // empty
  }
});
if (!rMiss.verify({ invalidates: inv })) throw new Error("L13 missingParent verify true failed");
mkdirSync(join(dir, "nope"));
if (rMiss.verify({ invalidates: inv })) throw new Error("L13 missingParent appeared failed");

const arch = `${ledger}.archive-0000000000000001`;
symlinkSync(ledger, arch);
const st = segmentStamp(arch);
if (sameStamp(st, st)) throw new Error("L18 symlink archive not INVALID_STAMP");
unlinkSync(arch);

process.stdout.write("true\n");
