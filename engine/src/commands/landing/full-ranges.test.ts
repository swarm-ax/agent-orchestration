import assert from "node:assert/strict";
import { test } from "node:test";

import { Defer } from "../review/report-text.ts";
import { fullRanges } from "./full-ranges.ts";
import { planRanges, snapshot } from "./range-plan.ts";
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

for (const same of [true, false]) {
  void test("both native continuations precede a single replay, result " + String(same), () => {
    const trace: string[] = [];
    const result = planRanges((decide) => {
      const execute = () => {
        trace.push("execute");
        return same;
      };
      const found = decide("pair", undefined, execute);
      assert.equal(decide("pair", undefined, execute), found);
      trace.push(String(found));
      return { reviews: [], head: String(found), inheritedFindings: [], lines: [] };
    }, false);
    assert.deepEqual(trace, ["false", "true", "execute"]);
    assert.equal(result.head, String(same));
  });
}

void test("one unsupported continuation prevents every replay", () => {
  let calls = 0;
  assert.throws(
    () =>
      planRanges((decide) => {
        if (decide("pair", undefined, () => ++calls > 0)) throw new Defer("unsupported");
        return { reviews: [], head: "", inheritedFindings: [], lines: [] };
      }, false),
    Defer,
  );
  assert.equal(calls, 0);
});

void test("snapshots share successful object reads but never refs or failures", () => {
  let calls = 0;
  const read = () => ({
    code: ++calls === 1 ? 1 : 0,
    text: "",
    stdout: "",
    stderr: "",
    stdoutBytes: new Uint8Array(),
  });
  const git = snapshot(read);
  const tree = ["rev-parse", "a".repeat(40) + "^{tree}"];
  git(tree);
  git(tree);
  git(tree);
  git(["rev-parse", "HEAD"]);
  git(["rev-parse", "HEAD"]);
  snapshot(read)(tree);
  assert.equal(calls, 5);
});
