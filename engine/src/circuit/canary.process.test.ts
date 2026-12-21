import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { openStateStore } from "../state-store/entry.ts";
import { createSqliteCircuitStore, tripCircuit } from "./entry.ts";

const entry = new URL("./entry.ts", import.meta.url).href;
const state = new URL("../state-store/entry.ts", import.meta.url).href;
const PROCESSES = 8;
const PER_PROCESS = 8;

const worker = `
import { createInterface } from "node:readline";
const { createSqliteCircuitStore, selectPool } = await import(${JSON.stringify(entry)});
const { openStateStore } = await import(${JSON.stringify(state)});
const store = createSqliteCircuitStore(openStateStore(process.env.DB));
console.log("ready");
const config = { enabled: true, ticketTtlMs: 60000, maxCooldownMs: 60000 };
for await (const _ of createInterface({ input: process.stdin })) break;
const out = [];
for (let i = 0; i < ${PER_PROCESS}; i++) out.push(selectPool(store, "pool", Number(process.env.NOW), config));
console.log(JSON.stringify(out));
process.exit(0);
`;

type Decision = { decision: string; ticket?: { ticketId: string }; reason?: string };

function runWorker(
  db: string,
  nowMs: number,
): { ready: Promise<void>; go: () => void; done: Promise<Decision[]> } {
  const child = spawn(process.execPath, ["--input-type=module", "-e", worker], {
    env: { ...process.env, DB: db, NOW: String(nowMs) },
    stdio: ["pipe", "pipe", "inherit"],
  });
  let stdout = "";
  let announce = (): void => undefined;
  const ready = new Promise<void>((resolve) => (announce = resolve));
  child.stdout.on("data", (chunk: Buffer) => {
    stdout += chunk.toString();
    if (stdout.includes("ready\n")) announce();
  });
  const done = new Promise<Decision[]>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) =>
      code === 0
        ? resolve(JSON.parse(stdout.slice(stdout.indexOf("ready\n") + 6)) as Decision[])
        : reject(new Error(`worker exit ${code}`)),
    );
  });
  return { ready, go: () => child.stdin.write("go\n"), done };
}

void test("64 selects across 8 processes at cooldown expiry elect exactly one canary", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "circuit-canary-process-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const db = join(root, "state.sqlite");
  const parent = openStateStore(db);
  tripCircuit(createSqliteCircuitStore(parent), "pool", 1000, 5000);
  const workers = Array.from({ length: PROCESSES }, () => runWorker(db, 5000));
  await Promise.all(workers.map((w) => w.ready));
  for (const w of workers) w.go();
  const decisions = (await Promise.all(workers.map((w) => w.done))).flat();
  parent.close();
  assert.equal(decisions.length, PROCESSES * PER_PROCESS);
  const canaries = decisions.filter((d) => d.decision === "canary");
  assert.equal(canaries.length, 1);
  assert.equal(new Set(canaries.map((d) => d.ticket?.ticketId)).size, 1);
  const fallbacks = decisions.filter((d) => d.decision === "fallback");
  assert.equal(fallbacks.length, 63);
  assert.ok(fallbacks.every((d) => d.reason === "canary-active"));
});
