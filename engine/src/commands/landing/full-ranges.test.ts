import assert from "node:assert/strict";
import { test } from "node:test";

import { Defer } from "../review/report-text.ts";
import { LandingError } from "./entry.ts";
import { fullRanges } from "./full-ranges.ts";
import { explore, settle, snapshot, type Replay } from "./range-plan.ts";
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

const open = () => undefined;
void test("Git decides an open comparison once, after a plan finds a native answer", () => {
  for (const same of [true, false]) {
    const trace: string[] = [];
    const execute = () => trace.push("execute") > 0 && same;
    const read = (name: string) => (replay: Replay) => {
      const found = replay("pair", execute, open);
      trace.push(name + String(found));
      return replay("pair", execute, open) === found && found;
    };
    assert.equal(settle(read("plan "), read("read ")), same);
    assert.deepEqual(trace, ["plan true", "execute", "read " + String(same)]);
  }
});

void test("no replay starts when every outcome defers, or when reads prove one that does", () => {
  const never = () => assert.fail("replayed");
  const all = (replay: Replay) => {
    replay("a", never, open);
    replay("b", never, open);
    throw new Defer("unsupported");
  };
  assert.throws(() => settle(all, all), new Defer("unsupported"));
  const one = (replay: Replay) => {
    if (!replay("a", never, () => false)) throw new Defer("unsupported");
  };
  assert.throws(() => settle(one, one), new Defer("unsupported"));
});

void test("a defer that would follow a replay is a hold", () => {
  const read = (replay: Replay) => {
    if (!replay("a", () => false, open)) throw new Defer("unsupported");
  };
  assert.throws(() => settle(read, read), LandingError);
});

void test("more open comparisons than the search covers leave the decision to Git", () => {
  let plans = 0;
  explore((replay) => {
    plans++;
    for (let i = 0; i < 20; i++) replay(String(i), () => true, open);
    throw new Defer("unsupported");
  });
  assert.equal(plans, 32);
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
