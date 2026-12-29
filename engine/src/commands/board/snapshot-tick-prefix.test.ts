import assert from "node:assert/strict";
import test from "node:test";

import { snapshotArgs } from "./snapshot-args.ts";
import { parseTickArgs } from "./tick-args.ts";

await test("unique prefixes store canonical keys and preserve literal operands", () => {
  for (const parse of [snapshotArgs, parseTickArgs]) {
    const result = parse(["--fr=t3", "--fu", "--fr", "codex", "--", "--f", "--fr=t3"], {});
    assert.ok("flags" in result);
    assert.deepEqual(
      result.flags,
      new Map<string, string | true>([
        ["--from", "codex"],
        ["--full", true],
      ]),
    );
    assert.deepEqual(result.positionals, ["--f", "--fr=t3"]);
  }
});
