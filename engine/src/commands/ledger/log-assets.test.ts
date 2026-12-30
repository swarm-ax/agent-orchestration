// `log` reads the same storage checks the review append now shares: this pins what `log` itself
// still defers on, the repository aliases included, and the rotation size it takes.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { preference } from "../../core/entry.ts";
import { guarded, handled } from "../shared/result.ts";
import { logAssets } from "./log-assets.ts";
import { ROTATE_BYTES } from "./store.ts";

const dir = mkdtempSync(join(tmpdir(), "log-assets-"));
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
let made = 0;

/** `log`'s answer for an assets file holding `text`: its rotation size, or its deferral. */
function read(text: string, env: Record<string, string> = {}): number | string {
  const name = `assets-${made++}.yaml`;
  writeFileSync(join(dir, name), text);
  let size = -1;
  const result = guarded(() => {
    size = logAssets(dir, name, env).rotateAt;
    return handled(0, []);
  });
  return result.status === "defer" ? result.reason : size;
}

const ledger = (lines: string) => `preferences:\n  ledger:\n${lines}`;

void test("log keeps deferring on repository aliases and the storage it does not mirror", () => {
  assert.equal(read(ledger("    repo_aliases: {a/b: c/d}\n")), "repo aliases need Python");
  assert.equal(read(ledger("    repo_aliases: {}\n")), ROTATE_BYTES);
  assert.equal(read(ledger("    layout: split\n")), "ledger.layout needs Python");
  assert.equal(
    read(ledger("    index_timeout_ms: 6000\n")),
    "ledger.index_timeout_ms needs Python",
  );
  assert.equal(read(ledger("    rotate_bytes: 25_000_000\n")), "assets need Python to read");
  assert.equal(read(ledger("    rotate_bytes: -1\n")), "assets need Python to read");
  assert.equal(read(ledger("    rotate_bytes: 2147483648\n")), "ledger.rotate_bytes needs Python");
  const overlay = "harnesses:\n  cli:\n    preferences:\n      ledger: {rotate_bytes: 9}\n";
  assert.equal(read(overlay), "harness preferences need Python");
  assert.equal(read("{}\n", { AO_LEDGER_INDEX: "yes" }), "AO_LEDGER_INDEX is invalid");
});

void test("log takes rotate_bytes and ignores the ledger keys it does not read", () => {
  assert.equal(read(ledger("    rotate_bytes: 25000000\n")), 25_000_000);
  assert.equal(read(ledger("    rotate_bytes: 0\n")), 0);
  assert.equal(
    read(ledger("    usage_rotate_bytes: 1000\n    optimistic_attempts: 3\n")),
    ROTATE_BYTES,
  );
  assert.equal(read("{}\n"), ROTATE_BYTES);
});

void test("a scoped read drops a decimal routine interval, as Python drops a float", () => {
  writeFileSync(
    join(dir, "routine.yaml"),
    "preferences: {tick: {interval_minutes: 7}}\n" +
      "harnesses: {t3: {routines: {tick: {interval_minutes: 30.0}}}}\n",
  );
  const env = { T3CODE_THREAD_ID: "thread" };
  const { assets } = logAssets(dir, "routine.yaml", env, false, true);
  assert.equal(preference(assets, "tick.interval_minutes"), 7);
});
