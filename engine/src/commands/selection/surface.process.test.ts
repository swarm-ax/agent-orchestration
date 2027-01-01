import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../../tooling/process-timeout.fixture.ts";
import { resetWrite, writeGuard } from "../../slice-router/wrote.ts";
import { runSurface } from "./surface.ts";

const oracle = new URL("../../../../skills/agent-orchestration/scripts/orch.py", import.meta.url)
  .pathname;
const now = "2026-10-01T12:00:00+00:00";

function fixture(name = "checkout") {
  const dir = mkdtempSync(join(tmpdir(), "surface-parity-"));
  const cwd = join(dir, name);
  mkdirSync(cwd);
  const env = {
    PATH: process.env.PATH,
    HOME: dir,
    LANG: "C.UTF-8",
    AO_HOST_ID: "surface-test",
    _AO_HANDED_OFF: "1",
    PYTHONDONTWRITEBYTECODE: "1",
  };
  const nodeAssets = join(dir, "node", "assets.yaml");
  const pythonAssets = join(dir, "oracle", "assets.yaml");
  const paths = [nodeAssets, pythonAssets];
  const ledgers = paths.map((path) => join(path, "..", "ledger.jsonl"));
  const indexes = ledgers.map((path) => path + ".gates.json");
  function assets(source: string): void {
    for (const path of paths) {
      mkdirSync(join(path, ".."), { recursive: true });
      writeFileSync(path, source);
    }
  }
  function run(...args: string[]) {
    const flags = [...args, "--now", now];
    resetWrite();
    const actual = runSurface(flags, { cwd, env, assetsPath: nodeAssets });
    assert.equal(actual.kind, "handled", JSON.stringify(actual));
    const expected = spawnSync("python3", ["-S", oracle, "surface", ...flags], {
      cwd,
      env: { ...env, AGENT_ORCHESTRATION_ASSETS: pythonAssets },
      encoding: "utf8",
      timeout: PROCESS_HANG_TIMEOUT_MS,
    });
    assert.ifError(expected.error);
    assert.deepEqual(
      [actual.exitCode, actual.stdout, actual.stderr],
      [expected.status, expected.stdout, expected.stderr],
    );
    const [ledger, oracleLedger] = ledgers.map((path) =>
      existsSync(path)
        ? readFileSync(path, "utf8")
            .trim()
            .split("\n")
            .map((line) => {
              const row = JSON.parse(line) as Record<string, unknown>;
              delete row.idempotency_key;
              return row;
            })
        : [],
    );
    assert.deepEqual(ledger, oracleLedger);
    const [index, oracleIndex] = indexes.map((path) =>
      existsSync(path) ? readFileSync(path, "utf8") : null,
    );
    assert.equal(index, oracleIndex);
    return { actual, ledger, index };
  }
  return {
    assets,
    cwd,
    env,
    run,
    policy: (lines: string) => writeFileSync(join(cwd, "AGENTS.md"), "## Orchestration\n" + lines),
    cleanup: () => {
      resetWrite();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

await test("surface creates, deduplicates and resolves an approval hold with typed inputs", () => {
  const box = fixture();
  try {
    box.policy("- Repo-name: orchard\n");
    box.assets("preferences:\n  new_conversations: [true, 1.0, {rate: 1.5}, null]\n");
    const first = box.run("--owner-steers");
    assert.equal(first.actual.exitCode, 3);
    assert.equal(first.ledger?.length, 1);
    assert.equal(writeGuard(["surface"])?.includes("ledger.jsonl"), true);
    assert.equal(box.run("--owner-steers").ledger?.length, 1);
    box.assets("preferences:\n  new_conversations: 2.0\n");
    assert.equal(box.run("--owner-steers").ledger?.length, 2);
    const resolved = box.run("--owner-steers", "--approved");
    assert.equal(resolved.ledger?.at(-1)?.reason, "resolved-override");
    assert.equal(resolved.index, null);
  } finally {
    box.cleanup();
  }
});

await test("surface derives its repository from origin, then from the checkout", () => {
  const box = fixture("orchard");
  try {
    const git = (...args: string[]) => {
      const result = spawnSync("git", args, {
        cwd: box.cwd,
        env: box.env,
        timeout: PROCESS_HANG_TIMEOUT_MS,
      });
      assert.equal(result.status, 0, result.stderr.toString());
    };
    git("init", "-q");
    git("remote", "add", "origin", "https://example.invalid/acme/Peach.git");
    box.assets("preferences:\n  ledger:\n    repo_aliases:\n      peach: stone-fruit\n");
    assert.ok(box.run("--repo", "stone-fruit").actual.stdout.includes("rule: bounded-work"));
    const hold = box.run("--repo", "orchard");
    assert.ok(hold.actual.stdout.includes("rule: other-repo"));
    assert.ok((hold.index ?? "").includes("surface:Peach/item-"));
    box.run("--repo", "orchard", "--approved");
    git("remote", "remove", "origin");
    box.policy("- Repo-name: invalid name\n");
    assert.ok(box.run("--repo", "orchard").actual.stdout.includes("rule: bounded-work"));
  } finally {
    box.cleanup();
  }
});

await test("surface reports unknown checkout identity and rejects float Surface options", () => {
  const box = fixture("wt-unknown");
  try {
    assert.ok(
      box
        .run("--repo", "orchard")
        .actual.stdout.startsWith("note: current repository name is unknown"),
    );
    assert.ok((box.run("--owner-steers").index ?? "").includes("surface:wt-unknown/unreferenced"));
    for (const value of ["2.0", '{"orchestrator_min_hours": 2.0}', "NaN", "1e400"]) {
      box.policy(`- Surface: ${value}\n`);
      assert.equal(box.run().actual.exitCode, 1);
    }
    box.policy('- Surface: {"future_option": 1e400}\n');
    assert.equal(box.run().actual.exitCode, 0);
  } finally {
    box.cleanup();
  }
});

await test("surface accepts repeated switches and ignores malformed alias containers", () => {
  const box = fixture();
  try {
    box.policy("- Repo-name: orchard\n");
    for (const aliases of ["null", "[one, two]", "42", "wrong"]) {
      box.assets(`preferences:\n  ledger:\n    repo_aliases: ${aliases}\n`);
      assert.ok(
        box
          .run("--repo", "orchard", "--stacked", "--stacked", "--approved", "--approved")
          .actual.stdout.includes("rule: stacked"),
      );
      assert.ok(
        box
          .run("--repo", "pear", "--no-conversations", "--no-conversations")
          .actual.stdout.includes("rule: harness"),
      );
    }
  } finally {
    box.cleanup();
  }
});

await test("surface records and resolves gates with malformed alias containers", () => {
  for (const aliases of ["null", "[one]", "[]", "42", "1.5", "true", "wrong", "''"]) {
    const box = fixture();
    try {
      box.policy("- Repo-name: orchard\n");
      box.assets(`preferences:\n  ledger:\n    repo_aliases: ${aliases}\n`);
      const hold = box.run("--owner-steers");
      assert.equal(hold.actual.exitCode, 3, aliases);
      assert.equal(hold.ledger?.length, 1, aliases);
      assert.ok((hold.index ?? "").includes("surface:orchard/unreferenced"), aliases);

      const indexed = box.run("--no-conversations");
      assert.equal(indexed.actual.exitCode, 0, aliases);
      assert.equal(indexed.index, null, aliases);
      assert.equal(indexed.ledger?.at(-1)?.reason, "resolved-changed", aliases);
    } finally {
      box.cleanup();
    }
  }
});

await test("surface reads literal tilde assets and honors kept Git overrides", () => {
  const box = fixture();
  try {
    mkdirSync(join(box.cwd, "~"));
    writeFileSync(
      join(box.cwd, "~", "assets.yaml"),
      "preferences:\n  surface:\n    orchestrator_min_phases: 2\n",
    );
    assert.ok(
      box
        .run("--assets", "~/assets.yaml", "--phases", "2", "--approved")
        .actual.stdout.includes("rule: phases"),
    );
    const git = spawnSync("git", ["init", "-q"], { cwd: box.cwd, env: box.env });
    assert.equal(git.status, 0);
    Object.assign(box.env, { GIT_DIR: join(box.cwd, ".git"), GIT_WORK_TREE: box.cwd });
    box.policy("- Repo-name: orchard\n");
    assert.ok(box.run("--repo", "orchard").actual.stdout.includes("rule: bounded-work"));
    Object.assign(box.env, {
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "remote.origin.url",
      GIT_CONFIG_VALUE_0: "https://example.invalid/pear.git",
    });
    box.policy("");
    assert.ok(box.run("--repo", "pear").actual.stdout.includes("rule: bounded-work"));
  } finally {
    box.cleanup();
  }
});

await test("surface keeps exact integers and decimals from a harness overlay in its gate digest", () => {
  const box = fixture();
  try {
    box.assets(
      "harnesses:\n  t3:\n    preferences:\n" +
        "      new_conversations: [9007199254740993, {n: 9007199254740995, d: 2.0}]\n",
    );
    Object.assign(box.env, { AGENT_ORCHESTRATION_HARNESS: "t3" });
    assert.equal(box.run("--owner-steers").actual.exitCode, 3);
  } finally {
    box.cleanup();
  }
});

const callerZones: Record<string, string>[] = [
  { TZ: "UTC" },
  { TZ: "America/New_York" },
  { TZ: "Etc/GMT+7" },
  { TZ: "EST5EDT" },
  { TZ: "EST5EDT", TZDIR: "/nonexistent" },
  { TZ: "AST4" },
  { TZ: "" },
  { TZ: "Invalid/Zone" },
  { TZ: "Asia/Kolkata", TZDIR: "/usr/share/zoneinfo" },
  {},
];

for (const zone of callerZones)
  await test(`surface records a hold in the caller's zone ${JSON.stringify(zone)}`, (t) => {
    const box = fixture();
    const prior = process.env.TZ;
    process.env.TZ = "Asia/Tokyo";
    t.after(() => {
      if (prior === undefined) delete process.env.TZ;
      else process.env.TZ = prior;
      box.cleanup();
    });
    // The caller's PATH has no date command.
    const env = { ...box.env, ...zone, PATH: "/nonexistent" };
    const actual = runSurface(["--owner-steers"], {
      cwd: box.cwd,
      env,
      assetsPath: join(env.HOME, "node", "assets.yaml"),
    });
    assert.equal(actual.kind, "handled", JSON.stringify(actual));
    const python = spawnSync("/bin/sh", ["-c", "command -v python3"], { encoding: "utf8" });
    const expected = spawnSync(python.stdout.trim(), ["-S", oracle, "surface", "--owner-steers"], {
      cwd: box.cwd,
      env: { ...env, AGENT_ORCHESTRATION_ASSETS: join(env.HOME, "oracle", "assets.yaml") },
      encoding: "utf8",
      timeout: PROCESS_HANG_TIMEOUT_MS,
    });
    assert.ifError(expected.error);
    assert.equal(expected.status, 3, expected.stderr);
    assert.deepEqual([actual.exitCode, actual.stdout], [expected.status, expected.stdout]);
    const [ours, theirs] = ["node", "oracle"].map((side) => {
      const text = readFileSync(join(env.HOME, side, "ledger.jsonl"), "utf8");
      return (JSON.parse(text) as { ts: string }).ts;
    });
    assert.equal(ours?.slice(19), theirs?.slice(19));
    const apart = Date.parse(theirs ?? "") - Date.parse(ours ?? "");
    assert.ok(apart >= 0 && apart < 10_000, `${String(ours)} vs ${String(theirs)}`);
  });
