import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { runFollowups } from "./entry.ts";

const ORCH = new URL("../../../../skills/agent-orchestration/scripts/orch.py", import.meta.url)
  .pathname;
const NOW = "2026-12-25T10:20:30+00:00";
const archive = "followups-archive.jsonl";
const provider = "providers:\n  - id: codex\n    status: ok\n";
const recorded = "    recorded_at: 2026-12-24T00:00:00+00:00\n";
const heading = "version: 1\n" + provider + "followups:\n";
const active = "  - kind: resume\n    ref: pending-ref\n    needs: any\n";
const old = active.replace("pending-ref", "old-ref") + recorded.replace("-24T", "-01T");
const catalog = "models:\n  - id: gpt-5.4\n    family: openai\n    rating: rated\n";
const archived =
  JSON.stringify({
    archived_at: "2026-12-10T00:00:00+00:00",
    followup: { kind: "resume", ref: "old-ref", needs: "any", seen_at: NOW },
  }) + "\n";

function seed(t: TestContext, assets?: string, archiveBody?: string): string {
  const home = mkdtempSync(join(tmpdir(), "followups-read-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  writeFileSync(join(home, "catalog.yaml"), catalog);
  if (assets !== undefined) writeFileSync(join(home, "assets.yaml"), assets);
  if (archiveBody !== undefined) writeFileSync(join(home, archive), archiveBody);
  return home;
}
const args = (home: string, mode: readonly string[]) => [
  "followups",
  "--now",
  NOW,
  "--assets",
  join(home, "assets.yaml"),
  "--catalog",
  join(home, "catalog.yaml"),
  ...mode,
];
const bytes = (home: string, name: string) => {
  const path = join(home, name);
  return existsSync(path) ? readFileSync(path) : undefined;
};
function compare(t: TestContext, mode: readonly string[], assets?: string, archiveBody?: string) {
  const py = seed(t, assets, archiveBody);
  const en = seed(t, assets, archiveBody);
  const oracle = spawnSync("python3", ["-I", "-B", ORCH, ...args(py, mode)], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: py, TMPDIR: py, AGENT_ORCHESTRATION_ENGINE: "python" },
  });
  assert.ifError(oracle.error);
  const result = runFollowups(args(en, mode), { home: en, env: { HOME: en } });
  assert.deepEqual(result, {
    status: "handled",
    exitCode: oracle.status,
    stdout: oracle.stdout,
    stderr: oracle.stderr,
  });
  for (const name of ["assets.yaml", archive]) assert.deepEqual(bytes(en, name), bytes(py, name));
}

const modes = [
  { name: "empty listing", flags: [] },
  { name: "default listing observes an undated entry", flags: [], assets: heading + active + old },
  {
    name: "due without offers uses asset readiness",
    flags: ["--due"],
    assets: heading + active + recorded,
  },
  {
    name: "due groups available offers",
    flags: ["--due", "--available", "codex:gpt-5.4"],
    assets: heading + active + recorded,
  },
  {
    name: "full due lists offers separately",
    flags: ["--due", "--full", "--available", "codex:gpt-5.4"],
    assets: heading + active + recorded,
  },
  {
    name: "available but exhausted stays pending",
    flags: ["--available", "codex:gpt-5.4"],
    assets: (heading + active + recorded).replace("status: ok", "status: exhausted"),
  },
  {
    name: "future resume stays pending until quota recovery",
    flags: ["--available", "codex:gpt-5.4"],
    assets: heading + active + recorded + "    after: 2026-12-26T12:00:00+00:00\n",
  },
  {
    name: "on-recovery resume can be due before after",
    flags: ["--due", "--available", "codex:gpt-5.4"],
    assets:
      heading + active + recorded + "    after: 2026-12-26T12:00:00+00:00\n    on_recovery: true\n",
  },
  {
    name: "stale listing caps after ten entries",
    flags: ["--stale"],
    assets:
      heading + Array.from({ length: 12 }, (_, i) => old.replace("old-ref", `old-${i}`)).join(""),
  },
  {
    name: "full expiry archives every stale entry",
    flags: ["--expire", "--full"],
    assets:
      heading + Array.from({ length: 12 }, (_, i) => old.replace("old-ref", `old-${i}`)).join(""),
  },
  { name: "explicit empty offers", flags: ["--available="], assets: heading + active + recorded },
  {
    name: "ref and kind are add operands",
    flags: ["--ref", "other", "--kind", "ui-review"],
    assets: heading + active + recorded,
  },
  {
    name: "stale observes without archiving",
    flags: ["--stale"],
    assets: heading + active + old,
    archiveBody: archived,
  },
  {
    name: "restore into existing assets",
    flags: ["--restore", "old-ref"],
    assets: heading + active,
    archiveBody: archived,
  },
  { name: "restore into absent assets", flags: ["--restore", "old-ref"], archiveBody: archived },
  {
    name: "restore skips a matching active key",
    flags: ["--restore", "old-ref"],
    assets: heading + old,
    archiveBody: archived,
  },
  { name: "unrecognized archive alias", flags: ["--archive"] },
  { name: "unrecognized all alias", flags: ["--all"] },
  { name: "unrecognized provider filter", flags: ["--provider", "codex"] },
];

for (const { name, flags, assets, archiveBody } of modes) {
  await test(`followups ${name} matches Python`, (t) => compare(t, flags, assets, archiveBody));
}

await test("followups read defers unsupported bytes before locking or staging", (t) => {
  for (const assets of [
    `\ufeff${heading}${active}`,
    (heading + active).replaceAll("\n", "\r\n"),
    "version: 1\nfollowups: [{kind: resume, ref: pending-ref}]\n",
    heading + active + "    extra: 9007199254740993\n",
    heading + active + "preferences:\n  large_count: 9007199254740993\n",
  ]) {
    const home = seed(t, assets, archived);
    const names = readdirSync(home);
    const result = runFollowups(args(home, ["--due"]), {
      home,
      env: { HOME: home },
      ops: {
        mkdirp: () => assert.fail("acquired a lock"),
        writeStaged: () => assert.fail("staged a write"),
      },
    });
    assert.equal(result.status, "defer", JSON.stringify(result));
    assert.deepEqual(readdirSync(home), names);
    assert.equal(bytes(home, "assets.yaml")?.toString(), assets);
    assert.equal(bytes(home, archive)?.toString(), archived);
  }
});
