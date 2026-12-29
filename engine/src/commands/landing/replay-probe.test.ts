import assert from "node:assert/strict";
import { test } from "node:test";

import type { Git } from "../review/entry.ts";
import { Defer } from "../review/report-text.ts";
import { probeReplay } from "./replay-probe.ts";

for (const driver of ["absent", "custom", "error"]) {
  void test("merge=text checks for a configured override: " + driver, () => {
    const git: Git = (rawArgs) => {
      let i = 0;
      while (i < rawArgs.length) {
        if (rawArgs[i] === "-c") i += 2;
        else if (rawArgs[i] === "--no-lazy-fetch") i += 1;
        else break;
      }
      const args = rawArgs.slice(i);
      let code = 0;
      let stdout = "";
      switch (args[0] ?? "") {
        case "diff-tree":
          stdout = ":100644 100644 base " + args.at(-2) + " M\0file\0";
          break;
        case "merge-file":
        case "cat-file":
          stdout = "merged";
          break;
        case "check-attr":
          stdout = "file\0merge\0text\0";
          break;
        case "config":
          assert.deepEqual(args, ["config", "--get", "merge.text.driver"]);
          code = driver === "absent" ? 1 : driver === "custom" ? 0 : 2;
          break;
        default:
          assert.fail("unexpected Git command " + args.join(" "));
      }
      return {
        code,
        stdout,
        text: stdout,
        stderr: "",
        stdoutBytes: Buffer.from(stdout),
        stderrBytes: Buffer.alloc(0),
      };
    };
    const run = () => probeReplay(git, { base: "a", head: "b" }, { base: "c", head: "d" });
    if (driver === "absent") assert.equal(run(), true);
    else assert.throws(run, Defer);
  });
}
