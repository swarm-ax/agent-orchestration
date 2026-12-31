// Fixture for the delta histories that land-check answers as Python does or leaves to it.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { test, type TestContext } from "node:test";

import { ref, setup } from "./full-range-fixture.process.test.ts";
import { cleanRow } from "./node-compositor-fixture.test.ts";
export { findings } from "./full-range-fixture.process.test.ts";

type Row = Record<string, unknown>;
type Fixture = ReturnType<typeof fixture>;
export type Case = {
  name: string;
  /** The reason the case deferred with before the port. */
  was: string;
  code: number;
  /** What Python must print, so a case cannot pass for another cause. */
  shows: string;
  options?: Row;
  rows: (fx: Fixture) => Row[];
};

function fixture(t: TestContext, options: Row = {}) {
  const policy = { max_rounds: 6, chain_automatic_merges: false, ...options };
  const fx = setup(t, "- Review-options: " + JSON.stringify(policy) + "\n");
  const review = (run: string, base: string, head: string, extra: Row = {}): Row => ({
    ...cleanRow(ref, base, head, run),
    ...extra,
  });
  const at = (sha: string) => fx.git("checkout", "-q", "--detach", sha);
  const merge = (sha: string) => {
    fx.git("merge", "-q", "--no-ff", sha, "-m", "merge");
    return fx.git("rev-parse", "HEAD");
  };
  /** Commit `text` to `file` on the current head. */
  const edit = (file: string, text: string) => {
    writeFileSync(fx.repo + "/" + file, text);
    fx.git("add", file);
    fx.git("commit", "-qm", "edit");
    return fx.git("rev-parse", "HEAD");
  };
  /** A commit beside the current head, which stays checked out. */
  const beside = (from: string, file: string) => {
    const here = fx.git("rev-parse", "HEAD");
    at(from);
    const sha = fx.commit(file);
    at(here);
    return sha;
  };
  return { ...fx, review, at, merge, edit, beside };
}
export const delta = (from: string, ...resolves: string[]): Row => ({ delta_from: from, resolves });

/** An author receipt for a range. */
export const receipt = (base: string, head: string): Row => ({
  event: "implementation",
  role: "implementer",
  repo: "demo",
  model: "alpha",
  ref,
  base,
  head,
});
export type Defer = Pick<Case, "name" | "options" | "rows"> & { reason: string };

export function parity(cases: readonly Case[]): void {
  for (const { name, was, code, shows, options, rows } of cases)
    void test(`${was}: ${name}`, (t) => {
      const fx = fixture(t, options);
      const all = rows(fx);
      const target = all.at(-1)?.["event"] === undefined ? all.pop() : undefined;
      fx.parity(all, code, typeof target?.["base"] === "string" ? target["base"] : fx.base, shows);
    });
}
/** Each case leaves the call before the lock and before a replay. */
export function defersAll(defers: readonly Defer[]): void {
  for (const { name, reason, options, rows } of defers)
    void test(`still defers, ${reason}: ${name}`, (t) => {
      const fx = fixture(t, options);
      assert.deepEqual(fx.native(rows(fx)).actual, { status: "defer", reason });
    });
}

if (import.meta.main)
  void test("beside commits next to a head that stays checked out", (t) => {
    const fx = fixture(t);
    const side = fx.beside(fx.base, "side");
    assert.equal(fx.git("rev-parse", "HEAD"), fx.head);
    assert.equal(fx.git("rev-parse", side + "^"), fx.base);
  });
