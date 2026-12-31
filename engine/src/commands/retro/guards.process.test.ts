import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { runRetroUpstream } from "./entry.ts";
import {
  BOUND,
  build,
  c,
  live,
  orch,
  register,
  seedRetroLock,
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
  c(
    "working directory is a link without a checkout",
    timed(),
    around((box) => {
      viewed("plain")(box);
      seedRetroLock(box);
    }),
  ),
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
    const box = build({ name: "path", args: via(), env: { PATH }, prepare: seedRetroLock });
    try {
      assert.equal(runIn(box, via()).status, "handled");
      assert.ok(readdirSync(box.adir).includes(RETRO_LOCK));
    } finally {
      rmSync(box.top, { recursive: true, force: true });
    }
  }
});

await test("a late unmodelled row defers under an existing lock without changing the ledger", async () => {
  const spec = { name: "changing", args: timed(), ...tracked(BOUND, live), prepare: seedRetroLock };
  const box = build(spec);
  const lock = join(box.adir, RETRO_LOCK);
  const before = readFileSync(lock);
  const script =
    `import sys,time\nsys.path.insert(0, ${JSON.stringify(scripts)})\nimport orch_ledger\n` +
    "with orch_ledger._sqlite_lock(sys.argv[1]):\n    print('held',flush=True)\n    time.sleep(0.7)\n" +
    "    open(sys.argv[2],'a').write('{\"v\": NaN}\\n')";
  const holder = spawn(
    "python3",
    ["-B", "-c", script, join(box.adir, RETRO_LOCK), join(box.adir, "ledger.jsonl")],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  try {
    await new Promise((done) => holder.stdout.once("data", done));
    assert.deepEqual(runIn(box, timed()), {
      status: "defer",
      reason: "row needs Python json",
    });
    assert.deepEqual(readFileSync(lock), before);
    assert.equal(readFileSync(join(box.adir, "ledger.jsonl"), "utf8"), BOUND + '{"v": NaN}\n');
    // The ledger is readable to Python and the late row does not cancel the active claim.
    const fallback = spawnSync(orch.file, [...orch.lead, ...timed()], {
      cwd: box.work,
      env: { ...box.env, _AO_HANDED_OFF: "1" },
      encoding: "utf8",
      timeout: 15_000,
    });
    assert.equal(fallback.error, undefined);
    assert.equal(fallback.status, 0, fallback.stderr);
    assert.ok(fallback.stdout.startsWith("action: obtain owner approval "));
  } finally {
    holder.kill();
    rmSync(box.top, { recursive: true, force: true });
  }
});
