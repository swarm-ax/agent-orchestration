import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { runRetroUpstream } from "./entry.ts";
import {
  BOUND,
  build,
  c,
  live,
  register,
  snapshot,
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

const SAW = "seen.txt";
const COUNT = "calls.txt";

/** A `flock` that stands in for the real one, so the test sees how the engine calls it. */
function standIn(box: Box, body: string): void {
  const dir = join(box.top, "stub");
  mkdirSync(dir);
  writeFileSync(join(dir, "flock"), `#!/bin/sh\n${body}\nexit 0\n`);
  chmodSync(join(dir, "flock"), 0o755);
  box.env.PATH = `${dir}:${process.env.PATH ?? ""}`;
}

function runIn(box: Box, args: string[]): ReturnType<typeof runRetroUpstream> {
  const [command = "", ...argv] = args;
  return runRetroUpstream(command, argv, { cwd: box.work, assetsPath: box.assets, env: box.env });
}

await test("the lock helper sees PATH and nothing else of the caller's environment", () => {
  const box = build({ name: "env", args: via(), env: { MY_SECRET_TOKEN: "super-secret-value" } });
  try {
    standIn(box, `/usr/bin/env > "${join(box.top, SAW)}"`);
    const result = runIn(box, via());
    assert.equal(result.status, "handled");
    const seen = readFileSync(join(box.top, SAW), "utf8");
    const lines = seen.split("\n");
    assert.ok(lines.some((line) => line.startsWith("PATH=")));
    for (const secret of ["MY_SECRET_TOKEN", "super-secret-value"])
      assert.ok(!seen.includes(secret), secret);
    assert.ok(!lines.some((line) => line.startsWith("HOME=")));
  } finally {
    rmSync(box.top, { recursive: true, force: true });
  }
});

await test("a ledger that changes under the lock is refused clearly, never deferred", () => {
  const spec = { name: "changing", args: timed(), ...tracked(BOUND, live) };
  const box = build(spec);
  try {
    const ledger = join(box.adir, "ledger.jsonl");
    const calls = join(box.top, COUNT);
    standIn(
      box,
      `n=$(cat "${calls}" 2>/dev/null || echo 0)\necho $((n + 1)) > "${calls}"\n` +
        `if [ "$n" -ge 1 ]; then printf '{"v": NaN}\\n' >> "${ledger}"; fi`,
    );
    const before = snapshot(box.top);
    const result = runIn(box, timed());
    assert.deepEqual(result, {
      status: "handled",
      exitCode: 1,
      stdout: "action: the ledger changed during the check; rerun retro-check\n",
      stderr: "",
    });
    assert.ok(readdirSync(box.adir).includes("ledger.jsonl.retro.lock"));
    assert.notDeepEqual(snapshot(box.top), before);
  } finally {
    rmSync(box.top, { recursive: true, force: true });
  }
});
