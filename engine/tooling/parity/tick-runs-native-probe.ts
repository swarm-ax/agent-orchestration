// Reads a fast usage row of a thread at work nested deeper than the native JSON reader goes, as the
// batch tick does, and prints what the tick made of it. `tick-runs-native.process.test.ts` builds
// this with scriptc: only a native build dropped the row, where Python reads it and acts.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";

import { requireNoFastRuns } from "../../src/commands/board/tick-runs.ts";

const dir = mkdtempSync(join(tmpdir(), "orch-tick-runs-native-"));
const ledger = join(dir, "ledger.jsonl");
const deep = "[".repeat(1000) + "]".repeat(1000);
const row = `{"event":"usage","source":"codex","tier_thread":"t-1","service_tier":"fast","x":${deep}}`;
writeFileSync(ledger, `${row}\n`);
let said = "answered";
try {
  requireNoFastRuns(undefined, new Map(), ledger, new Set(["t-1"]));
} catch (error) {
  said = error instanceof Error ? error.message : String(error);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
process.stdout.write(`${said}\n`);
