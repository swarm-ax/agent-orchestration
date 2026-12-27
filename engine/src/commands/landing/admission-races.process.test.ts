import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { landCheckCmd } from "./entry-p9b.ts";
import { appendRow, cleanRow, makeRepoFixture, runPy } from "./node-compositor-fixture.test.ts";

for (const change of ["config", "git"]) {
  void test("admission stops before mutation on second read: " + change, (t) => {
    for (const python of [true, false]) {
      const fx = makeRepoFixture("## Orchestration\n- Repo-name: demo\n- Land: squash merge\n");
      t.after(() => rmSync(fx.dir, { recursive: true, force: true }));
      const { base, head, repo, assets, env } = fx;
      const target = "github.com/org/demo#11";
      const range = {
        repo: "github.com/org/demo",
        target,
        base,
        head,
        base_ref: "main",
        draft: false,
        merge_queue: false,
      };
      const log = join(fx.dir, "calls");
      const adapter = join(fx.dir, "adapter");
      const ledger = join(fx.dir, "state/ledger.jsonl");
      appendRow(ledger, cleanRow(target, base, head, "review"));
      const edit =
        change === "git"
          ? 'subprocess.check_call(["git","update-ref","refs/remotes/origin/main","HEAD"],cwd=' +
            JSON.stringify(repo) +
            ")"
          : "open(" +
            JSON.stringify(assets) +
            ', "a").write("providers:\\n  extra:\\n    aliases: [other]\\n")';
      writeFileSync(
        adapter,
        `#!/usr/bin/env python3
import sys, json, subprocess
op = json.load(sys.stdin)["operation"]
with open(${JSON.stringify(log)}, "a+") as f:
    f.write(op+"\\n")
    f.seek(0)
    reads = f.read().splitlines().count("read")
if op == "read":
    if reads == 2: ${edit}
    print(${JSON.stringify(JSON.stringify(range))})
elif op == "status": print('{"status":"not admitted"}')
else: print('{"status":"merged","sha":"${head}"}')
`,
        { mode: 0o755 },
      );
      const args = [
        "--ref",
        target,
        "--target",
        target,
        "--risk",
        "low",
        "--repo-dir",
        repo,
        "--adapter",
        adapter,
        "--operation",
        "merge",
        "--assets",
        assets,
        "--ledger",
        ledger,
      ];
      const result = python ? runPy(args, repo, env) : landCheckCmd(args, { cwd: repo, env });
      assert.equal(
        readFileSync(log, "utf8"),
        "read\nstatus\nread\nstatus\n",
        JSON.stringify(result),
      );
      assert.ok("exitCode" in result);
      assert.equal(result.exitCode, 3);
      assert.ok(
        result.stdout.includes("identity evidence changed before admission"),
        result.stdout,
      );
    }
  });
}
