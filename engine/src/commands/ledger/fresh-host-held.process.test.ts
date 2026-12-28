import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { append } from "../../commands-routing/record-write.ts";
import { runPorted } from "../../slice-router/wire.ts";
import { createReadJournal } from "../review/entry-e1.ts";
import { reviewWriter } from "../review/review-append.ts";
import { reviewsLockBudget } from "../review/reviews-lock.ts";

const skillVersion =
  readFileSync(join(import.meta.dirname, "../../../../skills/agent-orchestration/SKILL.md"), "utf8")
    .split("\n")
    .find((line) => line.startsWith('  version: "'))
    ?.slice('  version: "'.length)
    .replace('"', "") ?? "";
if (skillVersion === "") throw new Error("metadata.version not found in SKILL.md");

function makeBox(prefix: string) {
  const base = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", prefix));
  const home = join(base, "home");
  const work = join(base, "work");
  mkdirSync(home, { recursive: true });
  mkdirSync(work, { recursive: true });
  return { base, home, work, cleanup: () => rmSync(base, { recursive: true, force: true }) };
}

function envOf(home: string, assets: string) {
  const merged: Record<string, string | undefined> = {
    HOME: home,
    PATH: process.env.PATH,
    AGENT_ORCHESTRATION_ASSETS: assets,
    AO_HOST_ID: undefined,
    XDG_STATE_HOME: undefined,
  };
  return Object.fromEntries(
    Object.entries(merged).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
}

await test("reviewWriter Held path creates nothing", () => {
  const box = makeBox("rv-held-");
  try {
    const ledger = join(box.home, "newdir/ledger.jsonl");
    const assets = { map: new Map(), text: "" };
    const env = envOf(box.home, join(box.home, "assets.yaml"));
    const write = reviewWriter(ledger, assets, { env, skillVersion });
    const held = write(
      { event: "self-review", repo: "demo", ref: "item-1", run_id: "s1", result: "clean" },
      () => "hold: snapshot changed",
    );
    assert.equal(held, "hold: snapshot changed");
    assert.equal(existsSync(join(box.home, "newdir")), false);
    assert.equal(existsSync(join(box.home, ".local")), false);
  } finally {
    box.cleanup();
  }
});

await test("append Held defer with host-id absent leaves no state and passes write guard", async () => {
  const box = makeBox("append-held-");
  try {
    const assetsPath = join(box.home, "assets.yaml");
    const ledger = join(box.home, "ledger.jsonl");
    writeFileSync(assetsPath, "preferences:\n  runtime:\n    engine: ts\n");
    writeFileSync(ledger, "");
    const env = envOf(box.home, assetsPath);
    const journal = createReadJournal();
    journal.scanLedger(ledger, (view) => [...view.readActiveChunks()]);
    writeFileSync(ledger, JSON.stringify({ event: "select", run_id: "r1" }) + "\n");
    let stderr = "";
    const code = await runPorted(["select"], {
      native: false,
      node: true,
      env,
      cwd: box.work,
      read: () => new TextEncoder().encode("preferences:\n  runtime:\n    engine: ts\n"),
      load: () =>
        Promise.resolve(() => {
          try {
            append(
              {
                ledger,
                assetsPath,
                assets: new Map(),
                env,
                journal,
                locks: reviewsLockBudget({}),
              },
              { event: "select", repo: "demo", ref: "item-1", run_id: "r1" },
              "r1",
            );
          } catch (error) {
            return { status: "defer", reason: (error as Error).message };
          }
          return { status: "handled", exitCode: 0, stdout: "", stderr: "" };
        }),
      stdout: () => undefined,
      stderr: (text) => {
        stderr += text;
      },
    });
    assert.equal(code, undefined, stderr);
    assert.equal(stderr, "");
    assert.equal(existsSync(join(box.home, ".local")), false);
  } finally {
    box.cleanup();
  }
});
