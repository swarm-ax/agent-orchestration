import assert from "node:assert/strict";
import { test } from "node:test";

import { checkRanges, fullRanges } from "./full-ranges.ts";
import { LandingAdviceError } from "./review-evidence.ts";

for (const unreadable of ["before", "after"]) {
  void test("unreadable " + unreadable + " blob prevents text-only carry", () => {
    const base = "1".repeat(40),
      prior = "2".repeat(40),
      head = "3".repeat(40);
    const git = (args: readonly string[]) => {
      const out = (text: string, code = 0) => ({
        code,
        text,
        stdout: text,
        stderr: "",
        stdoutBytes: Buffer.from(text),
      });
      if (args.includes("--raw")) return out(":100644 100644 before after M\0doc.md\0");
      if (args.includes("--numstat")) return out("1\t1\tdoc.md\0");
      if (args[0] === "cat-file" && args[1] === "blob")
        return out("", args[2] === unreadable ? 1 : 0);
      if (args[0] === "merge-base") return out(base);
      if (args[0] === "rev-parse") return out(String(args.at(-1)).slice(0, 40));
      return out("commit");
    };
    const lp = { ref: "item", repo: "demo", options: { text_only_paths: ["doc.md"] } };
    const rc = { git, pol: { lp }, pre: { repoDir: "/repo" }, a: {} } as unknown as Parameters<
      typeof fullRanges
    >[0];
    const rows = [{ ref: "item", base, head: prior, result: "clean", dirty: false, run_id: "one" }];
    assert.throws(
      () => fullRanges(rc, rows, base, head),
      (e: unknown) =>
        e instanceof LandingAdviceError &&
        e.message.includes("'doc.md (unreadable front matter)' outside the text-only allowance"),
    );
  });
}

// No delta keeps the ordinary route. Admitted deltas reach matching. Oversized histories
// must leave both passes before Git, replay or any caller-owned lock or write.
for (const [size, marks, over] of [
  [11, 13, false],
  [63, 0, false],
  [64, 0, false],
  [65, 0, true],
  [27, 37, false],
  [25, 40, false],
  [13, 77, true],
] as const) {
  void test(`delta admission: ${size} reviews and ${marks} resolutions`, () => {
    const [base, head, old] = ["1".repeat(40), "2".repeat(40), "3".repeat(40)] as const;
    const row = { ref: "item", base, head: old, result: "clean", dirty: false };
    const rows = Array.from({ length: size }, (_, i) => ({
      ...row,
      run_id: String(i),
      ...(i ? {} : { delta_from: base, resolves: Array<string>(marks).fill("fix") }),
    }));
    const calls = { git: 0, replay: 0 };
    const git = (args: readonly string[]) => {
      calls.git++;
      if (args.includes("merge-tree") || args.includes("--remerge-diff")) calls.replay++;
      throw new Error("reached Git");
    };
    const names = new Set(["demo"]);
    const lp = { ref: "item", repo: "demo", names, trustedNames: names, options: {} };
    const rc = { git, pol: { lp }, a: {} } as unknown as ReturnType<
      Parameters<typeof checkRanges>[0]
    >;
    for (const run of [
      () => checkRanges(() => rc, rows, { base, head }),
      () => fullRanges(rc, rows, base, head, true),
      () => fullRanges(rc, rows, base, head),
    ]) {
      assert.throws(
        run,
        (error: unknown) =>
          error instanceof Error && error.message === (over ? "long delta history" : "reached Git"),
      );
    }
    if (over) assert.deepEqual(calls, { git: 0, replay: 0 });
  });
}
void test("long full-only history keeps its native answer", () => {
  const base = "1".repeat(40),
    head = "2".repeat(40);
  const rows = Array.from({ length: 65 }, (_, i) => ({
    ref: "item",
    base,
    head,
    dirty: false,
    result: "clean",
    run_id: String(i),
  }));
  const rc = { a: {}, pol: { lp: { options: {} } } } as unknown as Parameters<typeof fullRanges>[0];
  assert.equal(fullRanges(rc, rows, base, head).reviews.length, 65);
});
