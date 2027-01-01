// Python's int() as the review reports and the CI advisory cache limit read it (`pyInt`).
import assert from "node:assert/strict";
import { test } from "node:test";

import { deferNow } from "../shared/result.ts";
import { anchorRepoDir, Defer, direct, held, pyInt, textLines } from "./report-text.ts";

void test("text lines handle empty buffers and short lines ending in carriage returns", () => {
  assert.deepEqual([...textLines(Buffer.alloc(0))], []);
  assert.deepEqual([...textLines(Buffer.from("a"))], ["a"]);
  assert.deepEqual([...textLines(Buffer.from("\r"))], ["\n"]);
  assert.deepEqual([...textLines(Buffer.from("a\r"))], ["a\n"]);
});

void test("pyInt strips only the spaces int() strips: \\x1c to \\x1f are a ValueError", () => {
  assert.equal(pyInt(" \t\n\v\f\r12\r\f\v\n\t "), 12);
  assert.equal(pyInt("\u00a0-1_0\u3000"), -10);
  for (const text of ["\x1c1", "1\x1d", "\x1e 1", "1 \x1f", "\x1c\u00a01", "\x1c\u0661", "1 2", ""])
    assert.equal(pyInt(text), undefined, JSON.stringify(text));
  assert.equal(pyInt("\u0661"), 1);
  assert.equal(pyInt("-１_٢𝟛"), -123);
  for (const text of ["²", "Ⅳ", "−١", "١__٢", "١ ٢"]) assert.equal(pyInt(text), undefined);
  assert.throws(() => pyInt("９".repeat(17)), Defer);
});

void test("pyInt defers past the 4,300 digits int() reads by default", () => {
  assert.equal(pyInt(`${"0".repeat(4299)}1`), 1);
  assert.equal(pyInt(`-${"0_".repeat(4299)}1`), -1);
  assert.equal(pyInt(`+${"0".repeat(4299)}1`), 1);
  assert.throws(() => pyInt(`${"0".repeat(4300)}1`), Defer);
  assert.throws(() => pyInt(` +${"0_".repeat(4300)}1 `), Defer);
});

void test("held drops queued output and writes on a shared deferral", () => {
  const lines: string[] = [];
  let writes = 0;
  assert.throws(
    () =>
      held(
        direct((line) => lines.push(line)),
        (out) => {
          out.print("queued");
          out.write(() => {
            writes++;
          });
          deferNow("changed inputs");
        },
      ),
    { message: "changed inputs" },
  );
  assert.deepEqual({ lines, writes }, { lines: [], writes: 0 });
});

void test("anchorRepoDir expands HOME once, as abspath(expanduser(...)) does", () => {
  for (const [home, expected] of [
    ["~/base", "/var/tmp/~/base/repo"],
    ["~svc", "/var/tmp/~svc/repo"],
  ] as const) {
    const a: Record<string, unknown> = { repo_dir: "~/repo" };
    anchorRepoDir(a, "/var/tmp", home);
    assert.equal(a.repo_dir, expected, home);
  }
});
