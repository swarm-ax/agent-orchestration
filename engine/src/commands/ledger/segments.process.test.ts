// Python's retention compacts the archives into a rollup and removes them, leaving the active file
// alone, at each step of a read. The reader must see every row or defer, never a part of them.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock, test } from "node:test";
import { fileURLToPath } from "node:url";

import { ledgerLines } from "./reader.ts";

const OLD = '{"model":"old"}\n';
const NEW = '{"model":"new"}\n';
const DEFERRALS = ["rotated ledger segments", "ledger archive is gone"];
const CALLS = ["openSync", "readdirSync", "lstatSync", "fstatSync", "readSync"] as const;
const scripts = fileURLToPath(
  new URL("../../../../skills/agent-orchestration/scripts", import.meta.url),
);
const RETAIN = `import sys
sys.path.insert(0, sys.argv[1])
import orch_ledger
orch_ledger._retain_segments(sys.argv[2], 10**20)`;

type Fs = Record<string, (...args: unknown[]) => unknown>;

/** Reads one archive and one active row while `intercept` sees every file call; `retain` compacts. */
function reading(intercept: (call: string, run: () => unknown, retain: () => void) => unknown): {
  texts: string[] | string;
  names: string[];
} {
  const folder = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "retention-")));
  const real = join(folder, "ledger.jsonl");
  fs.writeFileSync(`${real}.archive-0000000000000001`, OLD);
  fs.writeFileSync(real, NEW);
  const retain = (): void => {
    execFileSync("python3", ["-B", "-c", RETAIN, scripts, real]);
  };
  for (const call of CALLS) {
    const original = (fs as unknown as Fs)[call];
    mock.method(fs, call, (...args: unknown[]) =>
      intercept(call, () => original?.(...args), retain),
    );
  }
  syncBuiltinESMExports();
  let texts: string[] | string;
  try {
    texts = [...ledgerLines(real)].map((line) => line.text);
  } catch (error) {
    texts = (error as Error).message;
  } finally {
    mock.restoreAll();
    syncBuiltinESMExports();
  }
  const names = fs.readdirSync(folder);
  fs.rmSync(folder, { recursive: true, force: true });
  return { texts, names };
}

await test("a compaction before any file call of a read hides no row", () => {
  let calls = 0;
  const whole = reading((_call, run) => {
    calls++;
    return run();
  });
  assert.deepEqual(whole.texts, [OLD.trimEnd(), NEW.trimEnd()]);
  assert.ok(calls > 5, `${calls} calls`);
  for (let at = 0; at < calls; at++) {
    let seen = 0;
    const { texts, names } = reading((_call, run, retain) => {
      if (seen++ === at) retain();
      return run();
    });
    assert.ok(names.includes("ledger.jsonl.rollup"), `${at}: ${names.join(" ")}`);
    assert.ok(!names.includes("ledger.jsonl.archive-0000000000000001"), `${at}: source removed`);
    if (typeof texts === "string") assert.ok(DEFERRALS.includes(texts), `call ${at}: ${texts}`);
    else assert.deepEqual(texts, [OLD.trimEnd(), NEW.trimEnd()], `call ${at}`);
  }
});

await test("a listing that caught neither the archive nor its rollup defers", () => {
  // A folder is read in several batches, so one listing can miss both names of a compaction.
  let torn = false;
  const { texts } = reading((call, run, retain) => {
    if (call !== "readdirSync" || torn) return run();
    torn = true;
    retain();
    return ["ledger.jsonl"];
  });
  assert.equal(texts, "rotated ledger segments");
});
