// Reads, as the batch tick does for a thread at work, a fast usage row nested deeper than the native
// JSON reader goes, and a line nested 100,000 deep that names no tier, where Python's `json.loads`
// raises RecursionError. Prints what the tick made of each. `tick-runs-native.process.test.ts` builds
// this with scriptc: only a native build dropped the first, and every build skipped the second.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";

import { requireNoFastRuns } from "../../src/commands/board/tick-runs.ts";

const nested = (depth: number): string => "[".repeat(depth) + "]".repeat(depth);
const lines = [
  `{"event":"usage","source":"codex","tier_thread":"t-1","service_tier":"fast","x":${nested(1000)}}`,
  nested(100_000),
];
const dir = mkdtempSync(join(tmpdir(), "orch-tick-runs-native-"));
try {
  for (const [index, line] of lines.entries()) {
    const ledger = join(dir, `ledger-${index}.jsonl`);
    writeFileSync(ledger, `${line}\n`);
    let said = "answered";
    try {
      requireNoFastRuns(undefined, new Map(), ledger, new Set(["t-1"]), { env: process.env });
    } catch (error) {
      said = error instanceof Error ? error.message : String(error);
    }
    process.stdout.write(`${said}\n`);
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
