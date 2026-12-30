import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { runRetroUpstream } from "./entry.ts";
import {
  BOUND,
  build,
  c,
  live,
  register,
  timed,
  tracked,
  via,
  type Box,
  type Case,
} from "./harness.process.test.ts";

// The oracle works from the real working directory, so a link into a checkout counts: this one is
// named like the repo and carries a retro policy the oracle rejects (exit 1, no lock file).
function checkout(box: Box): string {
  const repo = join(box.top, "demo-app");
  mkdirSync(join(repo, ".agents"), { recursive: true });
  mkdirSync(join(repo, "sub"));
  spawnSync("git", ["init", "-q", repo]);
  writeFileSync(join(repo, ".agents", "orchestration.md"), "- Retro: {max_groups_per_day: nope}\n");
  return repo;
}

function viewed(reach: "leaf" | "parent" | "plain" | "dangling"): (box: Box) => void {
  return (box) => {
    const view = join(box.top, "view");
    if (reach === "plain") mkdirSync(join(box.top, "plain"));
    if (reach === "plain") symlinkSync(join(box.top, "plain"), view);
    else if (reach === "dangling") symlinkSync(join(box.top, "nowhere"), view);
    else symlinkSync(reach === "leaf" ? join(checkout(box), "sub") : checkout(box), view);
    box.work = reach === "parent" ? join(view, "sub") : view;
  };
}

const around = (prepare: (box: Box) => void): Partial<Case> => tracked(BOUND, { ...live, prepare });
const cases: Case[] = [
  c("working directory is a link into a checkout subdirectory", timed(), {
    ...around(viewed("leaf")),
    defers: true,
  }),
  c("working directory is below a link to a checkout", timed(), {
    ...around(viewed("parent")),
    defers: true,
  }),
  c("working directory is a link that cannot be resolved", timed(), {
    ...around(viewed("dangling")),
    defers: true,
  }),
  c("working directory is a link without a checkout", timed(), around(viewed("plain"))),
];

await register(cases);

const scripts = new URL("../../../../skills/agent-orchestration/scripts/", import.meta.url)
  .pathname;
const RETRO_LOCK = "ledger.jsonl.retro.lock.sqlite";

function runIn(box: Box, args: string[]): ReturnType<typeof runRetroUpstream> {
  const [command = "", ...argv] = args;
  return runRetroUpstream(command, argv, { cwd: box.work, assetsPath: box.assets, env: box.env });
}

await test("the lock needs no helper on PATH", () => {
  for (const PATH of ["", "bin:."]) {
    const box = build({ name: "path", args: via(), env: { PATH } });
    try {
      assert.equal(runIn(box, via()).status, "handled");
      assert.ok(readdirSync(box.adir).includes(RETRO_LOCK));
    } finally {
      rmSync(box.top, { recursive: true, force: true });
    }
  }
});

await test("a ledger that changes under the lock is refused clearly, never deferred", async () => {
  const spec = { name: "changing", args: timed(), ...tracked(BOUND, live) };
  const box = build(spec);
  const script =
    `import sys,time\nsys.path.insert(0, ${JSON.stringify(scripts)})\nimport orch_ledger\n` +
    "with orch_ledger._sqlite_lock(sys.argv[1]):\n    print('held',flush=True)\n    time.sleep(0.7)\n" +
    '    open(sys.argv[2],\'a\').write(\'{"event": "filing", "v": NaN}\\n\')';
  const holder = spawn(
    "python3",
    ["-B", "-c", script, join(box.adir, RETRO_LOCK), join(box.adir, "ledger.jsonl")],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  try {
    await new Promise((done) => holder.stdout.once("data", done));
    assert.deepEqual(runIn(box, timed()), {
      status: "handled",
      exitCode: 1,
      stdout: "action: the ledger changed during the check; rerun retro-check\n",
      stderr: "",
    });
  } finally {
    holder.kill();
    rmSync(box.top, { recursive: true, force: true });
  }
});
