// Native scriptc probe for PR-J1: verifies normStamp (no bigint[] error in select --run-id) and
// createLedgerRecorder (scanLedger / verify) in a real compiled binary.
import { Buffer } from "node:buffer";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  closeSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  readFileSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import process from "node:process";

import { runSelect } from "../../src/commands-routing/select.ts";
import {
  captureLedgerRevision,
  createInvalidates,
  createLedgerRecorder,
  INVALID_STAMP,
  sameStamp,
  segmentStamp,
  unaffectedTail,
} from "../../src/commands/review/entry-e1.ts";

const ASSETS = [
  "version: 1",
  "providers:",
  "  - id: claude",
  "    status: ok",
  "  - id: codex",
  "    status: ok",
  "",
].join("\n");

const dir = process.argv[2] ?? "/tmp";
const home = join(dir, "home");
const work = join(dir, "work");
mkdirSync(home, { recursive: true });
mkdirSync(work, { recursive: true });

const assetsPath = join(home, "assets.yaml");
const selectLedger = join(home, "ledger.jsonl");
writeFileSync(assetsPath, ASSETS);
writeFileSync(selectLedger, '{"event":"usage"}\n');
const env: Record<string, string | undefined> = {
  PATH: process.env.PATH,
  HOME: home,
  XDG_STATE_HOME: join(home, "state"),
  XDG_CACHE_HOME: join(home, "cache"),
  AGENT_ORCHESTRATION_ASSETS: assetsPath,
  AO_HOST_ID: "native-probe",
};
spawnSync("git", ["init", "-q"], { cwd: work, env });
spawnSync("git", ["remote", "add", "origin", "https://github.com/acme/orchard.git"], {
  cwd: work,
  env,
});
writeFileSync(join(work, "AGENTS.md"), "## Orchestration\n\n- Repo-name: orchard\n");

// 1. select --run-id with an existing ledger (bigint stamps in normStamp) writes select-receipt natively.
const sel = runSelect(
  [
    "--role",
    "reviewer",
    "--available",
    "claude:claude-opus-5-5,codex:gpt-6-2-sol",
    "--implementer",
    "claude-opus-5-5",
    "--complexity",
    "standard",
    "--risk",
    "low",
    "--repo",
    "orchard",
    "--ref",
    "#101",
    "--run-id",
    "auto",
  ],
  { cwd: work, assetsPath, repoRoot: work, env },
);
if (sel.kind !== "handled" || sel.exitCode !== 0)
  throw new Error(`select --run-id failed in native binary: ${JSON.stringify(sel)}`);
if (!readFileSync(selectLedger, "utf8").includes('"select-receipt"'))
  throw new Error("select --run-id did not write select-receipt");

// 2. tail-guard normStamp / sameStamp / unaffectedTail + ledger-scan (L1, L6, L13, L16, L18).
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
