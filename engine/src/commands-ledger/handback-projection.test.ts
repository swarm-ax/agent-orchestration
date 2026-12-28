import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { boot } from "../index-store/boot.ts";
import { buildInProcessGeneration } from "../index-store/in-process.ts";
import { handbackReceiptLines } from "./handback-projection.ts";

const GEN = "00000000000000000000000000000001";

function cacheDir(cacheRoot: string, ledger: string): string {
  const hash = createHash("sha256").update(ledger, "utf8").digest("hex");
  return join(cacheRoot, "agent-orchestration", "ledger", hash, "v1");
}

void test("handbackReceiptLines reads indexed rows from an existing in-process projection", (t) => {
  const identity = boot();
  if (identity === null) return;
  const root = mkdtempSync(join(tmpdir(), "hb2-proj-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cacheRoot = join(root, "cache");
  mkdirSync(cacheRoot, { mode: 0o700 });
  const ledger = join(root, "ledger.jsonl");
  const target = JSON.stringify({ event: "handback-receipt", ref: "item-7", repo: "orchard" });
  const other = JSON.stringify({ event: "handback-receipt", ref: "item-9", repo: "orchard" });
  writeFileSync(ledger, `${target}\n${other}\n`, { mode: 0o600 });

  const dir = cacheDir(cacheRoot, ledger);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(ledger, { bigint: true });
  const built = buildInProcessGeneration({
    ledger,
    cacheDir: dir,
    files: [
      {
        suffix: "",
        dev: String(stat.dev),
        ino: String(stat.ino),
        size: Number(stat.size),
        stamp: `${stat.mtimeNs}:${stat.ctimeNs}`,
      },
    ],
    generation: GEN,
    boot: identity,
  });
  assert.equal(built.status, "ok");
  writeFileSync(
    join(dir, "current"),
    JSON.stringify({ schema: 1, generation: GEN, boot: identity }),
    {
      mode: 0o600,
    },
  );

  const rows = [
    ...handbackReceiptLines(ledger, "item-7", true, {
      XDG_CACHE_HOME: cacheRoot,
      AO_LEDGER_INDEX: "1",
    }),
  ];
  assert.deepEqual(rows, [target]);
});
