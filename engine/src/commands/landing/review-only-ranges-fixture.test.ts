// Shared by the review-only-ranges*.process.test.ts files (#617 C1-B5c): `--ref github.com/...#N`
// without `--target` over ledgers whose reviews cover more than the landing range.
import assert from "node:assert/strict";
import { readdirSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import type { TestContext } from "node:test";

import { ref, setup } from "./full-range-fixture.process.test.ts";

export type Row = Record<string, unknown>;
type Range = Readonly<{ base?: string; head?: string }>;

/** Drop the clock and the random key; every other field of an appended event must match. */
function stable(text: string): Row[] {
  const lines = text.split("\n").filter(Boolean);
  return lines.map((line) => ({ ...(JSON.parse(line) as Row), ts: "", idempotency_key: "" }));
}

export function reviewOnly(t: TestContext, options: Row = {}): ReturnType<typeof fixture> {
  return fixture(t, options);
}
function fixture(t: TestContext, options: Row) {
  const fx = setup(t, "- Review-options: " + JSON.stringify({ max_rounds: 6, ...options }) + "\n");
  const { args, repo, ledger } = fx;
  const assets = String(args[args.indexOf("--assets") + 1]);
  /** Stratum 05, or stratum 17 with `merge`. The range defaults to the fixture's base and HEAD. */
  function call(merge: boolean, range: Range) {
    const base = range.base ?? fx.base;
    const next = ["--ref", ref, "--repo-name", "demo", "--repo", repo, "--base", base];
    next.push("--head", range.head ?? fx.git("rev-parse", "HEAD"), "--risk", "low");
    next.push("--ledger", ledger, "--assets", assets);
    args.splice(0, args.length, ...next, ...(merge ? ["--operation", "merge"] : []));
    return base;
  }
  /** Drop what an earlier call left beside the ledger: its lock and its record of repeated holds. */
  function forget(): void {
    for (const name of readdirSync(dirname(ledger)))
      if (name.startsWith("ledger.jsonl.")) rmSync(dirname(ledger) + "/" + name);
  }
  // Git may write below the home directory on any call.
  const files = () =>
    readdirSync(dirname(repo), { recursive: true, encoding: "utf8" })
      .filter((name) => !name.startsWith("home/"))
      .sort();
  /**
   * Both strata print what Python prints, exit alike and append the same rows. Returns the events
   * that each stratum appended.
   */
  function parity(rows: Row[], code: number, pattern = "", range: Range = {}): unknown[][] {
    return [false, true].map((merge) => {
      forget();
      const { actual, py, written, oracle } = fx.run(rows, call(merge, range));
      assert.equal(py.exitCode, merge ? 3 : code, py.stdout + py.stderr);
      const shown = merge && code === 0 ? "no live forge adapter" : pattern;
      assert.ok(py.stdout.includes(shown), py.stdout);
      assert.deepEqual(actual, { status: "handled", ...py });
      assert.deepEqual(stable(written), stable(oracle));
      return stable(oracle).map((row) => row.event);
    });
  }
  /** Both strata leave the call to Python before the lock: no lock file, replay or ledger write. */
  function defers(rows: Row[], reason: string, range: Range = {}): void {
    for (const merge of [false, true]) {
      const base = call(merge, range);
      fx.native([], base); // Settle the files that any call writes, such as the forge state.
      forget(); // A lock file from that call would hide one that the deferral creates.
      const before = files();
      assert.ok(!before.some((name) => name.includes(".lock")), before.join("\n"));
      const { actual } = fx.native(rows, base);
      assert.deepEqual(actual, { status: "defer", reason });
      assert.deepEqual(files(), before);
    }
  }
  return { ...fx, parity, defers };
}
