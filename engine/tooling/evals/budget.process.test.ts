import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import test from "node:test";

const module = new URL("./budget.ts", import.meta.url).href;

function reservation(path: string): Promise<number> {
  const code = `import { reserve } from ${JSON.stringify(module)}; try { reserve(${JSON.stringify(path)}, 60, 100); } catch { process.exitCode = 3; }`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", code], { stdio: "ignore" });
  return new Promise((resolve) => child.on("close", (status) => resolve(status ?? -1)));
}

await test("two runners reserving at once cannot together exceed the monthly cap", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "evals-race-")), "budget.json");
  const statuses = await Promise.all([reservation(path), reservation(path)]);
  assert.deepEqual(
    [...statuses].sort((a, b) => a - b),
    [0, 3],
  );
  const stored: unknown = JSON.parse(readFileSync(path, "utf8"));
  assert.deepEqual(Object.values(stored as object).slice(1), [60]);
});
