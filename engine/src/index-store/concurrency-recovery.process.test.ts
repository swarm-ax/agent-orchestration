import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../tooling/process-timeout.fixture.ts";
import { appendLocked, ROTATE_BYTES } from "../commands/ledger/store.ts";
import { runPlansItem } from "../commands/plans/item.ts";
import { ledgerEntries } from "../commands/review/ledger-read.ts";
import { readStable, replaceChecked } from "../plan-catalog/files.ts";

const NOW = "2026-11-20T21:00:00Z";
const PLAN = `# Fixture plan

## Current state
Prose to preserve.

| ID | Item | State | PR / issue | Needs owner | Threads | Note | After | Updated |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| a | Seed item | pending |  | no |  |  |  |  |
`;

const TORN_TAILS: readonly { label: string; tail: string }[] = [
  { label: "partial JSON tail", tail: '{"event":"select"' },
  { label: "NUL-filled tail", tail: "\0".repeat(64) },
];

const FILES_URL = new URL("../plan-catalog/files.ts", import.meta.url).href;
const LOCK_DB_URL = new URL("../commands/shared/lock-db.ts", import.meta.url).href;

function sandbox(t: TestContext): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ao-u3e-recovery-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function row(ref: string): Record<string, unknown> {
  return {
    event: "select",
    repo: "demo-app",
    ref,
    complexity: "standard",
    risk: "low",
    provider: "p",
    model: "m",
    effort: "low",
    role: "reviewer",
    observed_at: NOW,
  };
}

function refsOf(ledger: string): string[] {
  return ledgerEntries(ledger, { strict: true }).map(([, entry]) => {
    const value = entry.get("ref");
    return typeof value === "string" ? value : "";
  });
}

function appendDedup(ledger: string, ref: string, rotateAt = ROTATE_BYTES): boolean {
  const payload = row(ref);
  return appendLocked(
    ledger,
    false,
    () => {
      const seen = ledgerEntries(ledger, { strict: true }).some(
        ([, entry]) =>
          entry.get("event") === payload.event &&
          entry.get("repo") === payload.repo &&
          entry.get("ref") === payload.ref,
      );
      return seen ? undefined : `${JSON.stringify(payload)}\n`;
    },
    undefined,
    rotateAt,
  );
}

function plansEnv(root: string): Parameters<typeof runPlansItem>[1] {
  return {
    cwd: root,
    home: root,
    repoRoot: root,
    assetsPath: join(root, "config", "assets.yaml"),
    env: {
      PATH: process.env.PATH,
      HOME: root,
      LC_ALL: "C.UTF-8",
    },
  };
}

function planItems(text: string): string[] {
  return text
    .split("\n")
    .filter(
      (line) => line.startsWith("| ") && !line.startsWith("| ID ") && !line.startsWith("| ---"),
    )
    .map((line) => line.split("|")[2]?.trim() ?? "");
}

await test("reader skips partial JSON and NUL-filled tails and preserves dedup state", (t) => {
  const root = sandbox(t);
  for (const { label, tail } of TORN_TAILS) {
    const ledger = join(root, `ledger-${label.replaceAll(" ", "-")}.jsonl`);
    writeFileSync(ledger, `${JSON.stringify(row("before"))}\n${tail}`, "utf8");
    assert.deepEqual(refsOf(ledger), ["before"], label);
    assert.equal(appendDedup(ledger, "before"), false, `${label}: dedup did not recover`);
  }
});

await test("first append after torn tail is visible across rotation and deduplicates", (t) => {
  const root = sandbox(t);
  for (const { label, tail } of TORN_TAILS) {
    const caseDir = join(root, label.replaceAll(" ", "-"));
    mkdirSync(caseDir, { recursive: true });
    const ledger = join(caseDir, "ledger.jsonl");
    assert.equal(appendDedup(ledger, "archived"), true, label);
    // Rotate the initial segment via the real store path (rotateAt=1).
    assert.equal(appendDedup(ledger, "rotated", 1), true, label);
    assert.ok(
      readdirSync(caseDir).some((name) => name === "ledger.jsonl.archive-0000000000000001"),
      `${label}: archive segment was not created`,
    );
    writeFileSync(ledger, `${JSON.stringify(row("before"))}\n${tail}`, "utf8");
    assert.equal(appendDedup(ledger, "after"), true, label);
    assert.deepEqual(refsOf(ledger), ["archived", "before", "after"], label);
    assert.equal(appendDedup(ledger, "after"), false, `${label}: duplicate append succeeded`);
  }
});

await test(
  "child killed with SIGKILL before plan replace preserves previous document and allows recovery",
  { timeout: PROCESS_HANG_TIMEOUT_MS },
  async (t) => {
    const root = sandbox(t);
    const plansDir = join(root, "plans");
    mkdirSync(plansDir);
    const planPath = join(plansDir, "fixture-0.md");
    writeFileSync(planPath, PLAN, "utf8");

    // Pause inside replaceChecked's readBytes check: staging file is written and synced,
    // immediately before renameSync swaps the document into place.
    const childCode = `
import { readFileSync } from "node:fs";
import { readStable, replaceChecked } from ${JSON.stringify(FILES_URL)};
import { holdPlanLock } from ${JSON.stringify(new URL("../plan-catalog/lock.ts", import.meta.url).href)};
const planPath = process.argv[1];
const release = holdPlanLock(planPath, process.env);
const base = readStable(planPath, readFileSync);
const stagedText = base.bytes.toString("utf8").replace("Seed item", "In flight");
replaceChecked(planPath, base, Buffer.from(stagedText, "utf8"), (path) => {
  process.stdout.write("staged\\n");
  // Block synchronously until killed with SIGKILL (avoid non-blocking stdin EAGAIN).
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  return readFileSync(path);
});
release();
`;
    const child = spawn(process.execPath, ["--input-type=module", "-e", childCode, planPath], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    const closed = new Promise<[number | null, NodeJS.Signals | null]>((resolve) => {
      child.once("close", (code, signal) => resolve([code, signal]));
    });
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    child.stdout.setEncoding("utf8");
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await closed.catch(() => undefined);
    });

    const ready = await new Promise<string>((resolve) => {
      let buf = "";
      const timer = setTimeout(() => resolve("timeout"), 8_000);
      timer.unref();
      const onData = (chunk: string) => {
        buf += chunk;
        if (buf.includes("\n")) {
          clearTimeout(timer);
          child.stdout.off("data", onData);
          resolve(buf.split("\n")[0] ?? "");
        }
      };
      child.stdout.on("data", onData);
    });
    assert.equal(ready, "staged", stderr);
    assert.ok(
      readdirSync(plansDir).includes("fixture-0.md.items.lock.sqlite"),
      "child did not create the real Items lock",
    );
    const probe = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { tryLockDb } from ${JSON.stringify(LOCK_DB_URL)}; const h = tryLockDb(process.argv[1]); process.stdout.write(h === undefined ? "busy" : "free"); h?.release();`,
        `${planPath}.items.lock.sqlite`,
      ],
      { encoding: "utf8" },
    );
    assert.equal(probe.status, 0, probe.stderr);
    assert.equal(probe.stdout, "busy", "child did not hold the real Items lock");

    child.kill("SIGKILL");
    const [code, signal] = await closed;
    assert.equal(code, null);
    assert.equal(signal, "SIGKILL");
    assert.equal(readFileSync(planPath, "utf8"), PLAN);

    const recovered = runPlansItem([planPath, "Recovered", "--new", "--now", NOW], plansEnv(root));
    assert.equal(recovered.status, "handled");
    assert.equal(recovered.exitCode, 0, recovered.stderr);
    assert.deepEqual(planItems(readFileSync(planPath, "utf8")).sort(), ["Recovered", "Seed item"]);
  },
);

await test("replaceChecked leaves conflicting external save intact and removes staging dir", (t) => {
  const root = sandbox(t);
  const plansDir = join(root, "plans");
  mkdirSync(plansDir);
  const planPath = join(plansDir, "fixture-0.md");

  for (const target of ["Seed item", "Prose to preserve."]) {
    writeFileSync(planPath, PLAN, "utf8");
    const base = readStable(planPath, readFileSync);
    const externalSave = PLAN.replace(target, "Editor save 0");

    // External save between readStable and replaceChecked triggers projection-replace refusal.
    writeFileSync(planPath, externalSave, "utf8");
    assert.throws(
      () =>
        replaceChecked(
          planPath,
          base,
          Buffer.from(PLAN.replace("Seed item", "In flight"), "utf8"),
          readFileSync,
        ),
      { message: "Markdown changed before projection replace" },
    );
    assert.equal(readFileSync(planPath, "utf8"), externalSave);
    assert.deepEqual(
      readdirSync(plansDir).filter((name) => name.startsWith(".orch-plan-")),
      [],
      `staging directory leaked (before replace) for ${target}`,
    );

    // External save racing the stability read inside replaceChecked also fails closed.
    writeFileSync(planPath, PLAN, "utf8");
    const secondBase = readStable(planPath, readFileSync);
    const repeatedSave = PLAN.replace(target, "Editor save 1");
    let mutated = false;
    assert.throws(
      () =>
        replaceChecked(
          planPath,
          secondBase,
          Buffer.from(PLAN.replace("Seed item", "In flight"), "utf8"),
          (path) => {
            if (!mutated) {
              mutated = true;
              writeFileSync(path, repeatedSave, "utf8");
            }
            return readFileSync(path);
          },
        ),
      { message: "Markdown changed while being read" },
    );
    assert.equal(readFileSync(planPath, "utf8"), repeatedSave);
    assert.deepEqual(
      readdirSync(plansDir).filter((name) => name.startsWith(".orch-plan-")),
      [],
      `staging directory leaked (during read) for ${target}`,
    );
  }
});
