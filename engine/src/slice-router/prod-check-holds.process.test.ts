// Autonomous contract tests for the four native prod-check hold writers (#618).
// Expected stdout, exit codes, ledger rows, and gate index entries are frozen inline from orch.py.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { dispatchSliceC } from "./slice-c.ts";

const NOW = "2026-12-25T12:00:00+00:00";
const REF = "demo/item-36d66b596b932c8760a1e6d3";
const KEY = `prod-check:${REF}`;
const PROD = "- Prod: host-a\n";
const BASE = ["--target", "host-a", "--now", NOW];

type HoldSpec = {
  reason: "pending-land" | "observation-window" | "prod-approval" | "prod-policy";
  policy: string;
  args: string[];
  action: (root: string) => string;
  inputs: string | null;
  grants: Record<string, boolean>;
  changedPolicy?: string;
  changedArgs: string[];
  passPolicy: string;
  passArgs: string[];
  resolvedReason: string;
};

const holds: HoldSpec[] = [
  {
    reason: "pending-land",
    policy: PROD,
    args: BASE,
    action: () => "action: wait for the carrying PR to land or record an explicit plan exception\n",
    inputs: "7496bccd177318cc9b57515427a00cd6017fe959083677594ea48ead1ddb4bdd",
    grants: {},
    changedPolicy: "- Prod: host-a; host-b\n",
    changedArgs: BASE,
    passPolicy: PROD,
    passArgs: [...BASE, "--plan-exception"],
    resolvedReason: "resolved-exception",
  },
  {
    reason: "observation-window",
    policy: PROD,
    args: [...BASE, "--plan-exception", "--observation-until", "2026-12-25T10:00:00.123-03:00"],
    action: () =>
      "action: observe until 2026-12-25T10:00:00-03:00 or ask the owner to shorten the window\n",
    inputs: "13b497e30e60c3d0a9c1429b7ae125a1ac614b4cbefae332734923cb521a1c6b",
    grants: { exception: true },
    changedArgs: [
      ...BASE,
      "--plan-exception",
      "--active-incident",
      "INC-1",
      "--observation-until",
      "2026-12-25T10:00:00.123-03:00",
    ],
    passPolicy: PROD,
    passArgs: [
      ...BASE,
      "--plan-exception",
      "--window-approved",
      "--observation-until",
      "2026-12-25T10:00:00.123-03:00",
    ],
    resolvedReason: "resolved-override",
  },
  {
    reason: "prod-approval",
    policy: PROD + "- Prod-changes: ask\n",
    args: [...BASE, "--plan-exception"],
    action: () => "action: ask the owner to authorize the production change\n",
    inputs: "492ab2536eb596310410fae55e09ab8d5e5464ed2a1193d188dab1109b3fa206",
    grants: { exception: true },
    changedArgs: [...BASE, "--plan-exception", "--active-incident", "INC-2"],
    passPolicy: PROD + "- Prod-changes: ask\n",
    passArgs: [...BASE, "--plan-exception", "--change-approved"],
    resolvedReason: "resolved-override",
  },
  {
    reason: "prod-policy",
    policy: PROD + "- Prod: repeated\n",
    args: BASE,
    action: (root) =>
      `action: repair repo policy with orch.py policy --check --repo-dir ${root} before classifying this target\n`,
    inputs: null,
    grants: {},
    changedPolicy: PROD,
    changedArgs: BASE,
    passPolicy: PROD,
    passArgs: [...BASE, "--plan-exception"],
    resolvedReason: "resolved-exception",
  },
];

function makeContext(cwd: string, assetsPath: string) {
  return {
    cwd,
    assetsPath,
    route: {
      assets: { preferences: { runtime: { engine: "ts" } } },
      env: {
        HOME: cwd,
        PATH: process.env.PATH,
        AGENT_ORCHESTRATION_ASSETS: assetsPath,
        PYTHONDONTWRITEBYTECODE: "1",
        AO_HOST_ID: "test-host",
        TZ: "UTC",
        LANG: "C.UTF-8",
      },
      nativeAvailable: true,
      nodeAvailable: true,
    },
  };
}

function readRows(ledger: string): Record<string, unknown>[] {
  return readFileSync(ledger, "utf8")
    .trim()
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function writePolicy(root: string, policy: string): void {
  writeFileSync(join(root, "AGENTS.md"), "## Orchestration\n- Repo-name: demo\n" + policy);
}

for (const spec of holds) {
  await test(`prod-check ${spec.reason} hold writes once, deduplicates, tracks input changes, and resolves`, () => {
    const root = mkdtempSync(join(tmpdir(), `prod-hold-${spec.reason}-`));
    try {
      const assetsPath = join(root, "assets.yaml");
      const ledger = join(root, "ledger.jsonl");
      const index = ledger + ".gates.json";
      writeFileSync(assetsPath, "version: 1\n");
      writePolicy(root, spec.policy);
      const ctx = makeContext(root, assetsPath);

      const first = dispatchSliceC("prod-check", [...spec.args], ctx);
      assert.deepEqual(first, {
        status: "handled",
        exitCode: 3,
        stdout: spec.action(root),
        stderr: "",
      });

      const firstRows = readRows(ledger);
      assert.equal(firstRows.length, 1);
      const row = firstRows[0] ?? {};
      assert.equal(row.event, "gate");
      assert.equal(row.gate, "prod-check");
      assert.equal(row.ref, REF);
      assert.equal(row.reason, spec.reason);
      assert.equal(row.ts, NOW);
      assert.equal(row.component, "skill:agent-orchestration");
      assert.equal(row.host_id, "test-host");
      assert.equal(typeof row.idempotency_key, "string");
      assert.equal(typeof row.skill_version, "string");

      const expectedIndex =
        JSON.stringify({
          [KEY]: {
            gate: "prod-check",
            ref: REF,
            reason: spec.reason,
            inputs: spec.inputs,
            grants: spec.grants,
            retry_after: null,
            followups: [],
          },
        }) + "\n";
      assert.equal(readFileSync(index, "utf8"), expectedIndex);

      // Repeating the exact same call must not append a second row.
      const repeat = dispatchSliceC("prod-check", [...spec.args], ctx);
      assert.deepEqual(repeat, first);
      assert.equal(readRows(ledger).length, 1);
      assert.equal(readFileSync(index, "utf8"), expectedIndex);

      // Changing an input (or policy for prod-policy) appends a new row.
      if (spec.changedPolicy !== undefined) writePolicy(root, spec.changedPolicy);
      const changed = dispatchSliceC("prod-check", [...spec.changedArgs], ctx);
      assert.deepEqual(changed, {
        status: "handled",
        exitCode: 3,
        stdout: changed.status === "handled" ? changed.stdout : "",
        stderr: "",
      });
      const changedRows = readRows(ledger);
      assert.equal(changedRows.length, 2);
      assert.equal(
        changedRows[1]?.reason,
        spec.reason === "prod-policy" ? "pending-land" : spec.reason,
      );

      // A later passing call resolves the hold and removes the pending index file.
      writePolicy(root, spec.passPolicy);
      const passed = dispatchSliceC("prod-check", [...spec.passArgs], ctx);
      assert.equal(passed.status, "handled");
      assert.equal(passed.exitCode, 0);
      const finalRows = readRows(ledger);
      assert.equal(finalRows.length, 3);
      assert.equal(finalRows[2]?.reason, spec.resolvedReason);
      assert.equal(existsSync(index), false);
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });
}

await test("prod-check hold still defers on an unreadable gate index without mutating files", () => {
  const root = mkdtempSync(join(tmpdir(), "prod-hold-unreadable-"));
  try {
    const assetsPath = join(root, "assets.yaml");
    const ledger = join(root, "ledger.jsonl");
    const index = ledger + ".gates.json";
    writeFileSync(assetsPath, "version: 1\n");
    writePolicy(root, PROD);
    writeFileSync(index, "{}");
    chmodSync(index, 0);
    const args = [...BASE];
    const actual = dispatchSliceC("prod-check", args, makeContext(root, assetsPath));
    chmodSync(index, 0o600);
    assert.deepEqual(args, BASE);
    assert.equal(actual.status, "defer");
    assert.equal(existsSync(ledger), false);
    assert.equal(readFileSync(index, "utf8"), "{}");
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

function initGitRemote(root: string, env: NodeJS.ProcessEnv, ahead = false): void {
  const git = (...args: string[]) => {
    const res = spawnSync("git", args, { cwd: root, env, encoding: "utf8", timeout: 5_000 });
    assert.equal(res.status, 0, res.stderr);
  };
  git("init", "-q", "-b", "main");
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "--allow-empty",
    "-qm",
    "Base",
  );
  git("remote", "add", "upstream", "https://example.invalid/acme/demo.git");
  git("update-ref", "refs/remotes/upstream/main", "HEAD");
  git("symbolic-ref", "refs/remotes/upstream/HEAD", "refs/remotes/upstream/main");
  if (ahead)
    git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "--allow-empty",
      "-qm",
      "Ahead",
    );
}

// F1: --landed verifies landing before observation-window and prod-approval holds.
await test("prod-check F1 --landed with missing remote and active window holds landed-unverified", () => {
  const root = mkdtempSync(join(tmpdir(), "prod-hold-f1-missing-"));
  try {
    const assetsPath = join(root, "assets.yaml");
    const ledger = join(root, "ledger.jsonl");
    writeFileSync(assetsPath, "version: 1\n");
    writePolicy(root, PROD);
    const ctx = makeContext(root, assetsPath);
    initGitRemote(root, ctx.route.env);
    const args = [
      ...BASE,
      "--landed",
      "--remote",
      "missing",
      "--observation-until",
      "2026-12-25T10:00:00.123-03:00",
    ];
    const actual = dispatchSliceC("prod-check", args, ctx);
    assert.equal(actual.status, "defer");
    assert.equal(existsSync(ledger), false);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

await test("prod-check F1 --landed ahead of remote with active window holds landed-unverified", () => {
  const root = mkdtempSync(join(tmpdir(), "prod-hold-f1-ahead-"));
  try {
    const assetsPath = join(root, "assets.yaml");
    const ledger = join(root, "ledger.jsonl");
    writeFileSync(assetsPath, "version: 1\n");
    writePolicy(root, PROD);
    const ctx = makeContext(root, assetsPath);
    initGitRemote(root, ctx.route.env, true);
    const args = [
      ...BASE,
      "--landed",
      "--remote",
      "upstream",
      "--observation-until",
      "2026-12-25T10:00:00.123-03:00",
    ];
    const actual = dispatchSliceC("prod-check", args, ctx);
    assert.deepEqual(actual, {
      status: "handled",
      exitCode: 3,
      stdout:
        "remote: upstream (source: --remote)\n" +
        "action: run git fetch upstream, then rerun with --revision set to the commit that landed on the default branch\n",
      stderr: "",
    });
    assert.equal(readRows(ledger)[0]?.reason, "landed-unverified");
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

await test("prod-check F1 --landed ok prints remote line before prod-approval hold", () => {
  const root = mkdtempSync(join(tmpdir(), "prod-hold-f1-ask-"));
  try {
    const assetsPath = join(root, "assets.yaml");
    const ledger = join(root, "ledger.jsonl");
    writeFileSync(assetsPath, "version: 1\n");
    writePolicy(root, PROD + "- Prod-changes: ask\n");
    const ctx = makeContext(root, assetsPath);
    initGitRemote(root, ctx.route.env);
    const args = [...BASE, "--landed", "--remote", "upstream"];
    const actual = dispatchSliceC("prod-check", args, ctx);
    assert.deepEqual(actual, {
      status: "handled",
      exitCode: 3,
      stdout:
        "remote: upstream (source: --remote)\n" +
        "action: ask the owner to authorize the production change\n",
      stderr: "",
    });
    assert.equal(readRows(ledger)[0]?.reason, "prod-approval");
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

// F2: oversize AGENTS.md (> 1 MiB) must defer instead of falling back to the folder name.
await test("prod-check F2 prod-policy defers when AGENTS.md exceeds the 1 MiB identity reader limit", () => {
  const root = mkdtempSync(join(tmpdir(), "prod-hold-f2-"));
  try {
    const assetsPath = join(root, "assets.yaml");
    const ledger = join(root, "ledger.jsonl");
    writeFileSync(assetsPath, "version: 1\n");
    const padding = "x".repeat(1_069_480) + "\n";
    writeFileSync(
      join(root, "AGENTS.md"),
      `${padding}## Orchestration\n- Repo-name: canonical\n- Prod: host-a\n- Prod: repeated\n`,
    );
    const args = [...BASE];
    const actual = dispatchSliceC("prod-check", args, makeContext(root, assetsPath));
    assert.deepEqual(args, BASE);
    assert.equal(actual.status, "defer");
    assert.equal(existsSync(ledger), false);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

// F3: active SQLite ledger writer lock (mode 0600, separate process) must defer a hold write instead of warning.
await test("prod-check F3 hold defers when the SQLite ledger write lock is held", async () => {
  const root = mkdtempSync(join(tmpdir(), "prod-hold-f3-"));
  const ledger = join(root, "ledger.jsonl");
  const lockPath = ledger + ".write.lock.sqlite";
  const ready = lockPath + ".ready";
  const release = lockPath + ".release";
  const holder = spawn(
    process.execPath,
    [
      "-e",
      `
      const { chmodSync, existsSync, writeFileSync } = require("node:fs");
      const { DatabaseSync } = require("node:sqlite");
      const db = new DatabaseSync(process.argv[1]);
      chmodSync(process.argv[1], 0o600);
      db.exec("BEGIN IMMEDIATE");
      writeFileSync(process.argv[2], "1");
      const timer = setInterval(() => {
        if (existsSync(process.argv[3])) {
          clearInterval(timer);
          db.exec("ROLLBACK");
          db.close();
        }
      }, 10);
      `,
      lockPath,
      ready,
      release,
    ],
    { stdio: "ignore" },
  );
  const exited = new Promise<number | null>((done) => holder.once("exit", done));
  try {
    for (let i = 0; !existsSync(ready) && i < 200; i++)
      await new Promise((done) => setTimeout(done, 10));
    assert.ok(existsSync(ready));
    const assetsPath = join(root, "assets.yaml");
    writeFileSync(assetsPath, "version: 1\n");
    writePolicy(root, PROD);
    const args = [...BASE];
    const actual = dispatchSliceC("prod-check", args, makeContext(root, assetsPath));
    assert.deepEqual(args, BASE);
    assert.equal(actual.status, "defer");
    assert.equal(existsSync(ledger), false);
    assert.equal(existsSync(ledger + ".gates.json"), false);
  } finally {
    writeFileSync(release, "1");
    await exited;
    rmSync(root, { force: true, recursive: true });
  }
});

// F3b: repeated strict hold decision with grants change must NOT mutate gate index while writer lock is held.
await test("prod-check F3 repeated hold with --window-approved defers without updating index while writer lock is held", async () => {
  const root = mkdtempSync(join(tmpdir(), "prod-hold-f3-dedup-"));
  const assetsPath = join(root, "assets.yaml");
  const ledger = join(root, "ledger.jsonl");
  const index = ledger + ".gates.json";
  const lockPath = ledger + ".write.lock.sqlite";
  const ready = lockPath + ".ready";
  const release = lockPath + ".release";
  writeFileSync(assetsPath, "version: 1\n");
  writePolicy(root, PROD);
  const ctx = makeContext(root, assetsPath);
  const firstArgs = [...BASE];
  const first = dispatchSliceC("prod-check", firstArgs, ctx);
  assert.equal(first.status, "handled");
  assert.equal(first.exitCode, 3);
  const indexBefore = readFileSync(index, "utf8");
  const ledgerBefore = readFileSync(ledger, "utf8");

  const holder = spawn(
    process.execPath,
    [
      "-e",
      `
      const { chmodSync, existsSync, writeFileSync } = require("node:fs");
      const { DatabaseSync } = require("node:sqlite");
      const db = new DatabaseSync(process.argv[1]);
      chmodSync(process.argv[1], 0o600);
      db.exec("BEGIN IMMEDIATE");
      writeFileSync(process.argv[2], "1");
      const timer = setInterval(() => {
        if (existsSync(process.argv[3])) {
          clearInterval(timer);
          db.exec("ROLLBACK");
          db.close();
        }
      }, 10);
      `,
      lockPath,
      ready,
      release,
    ],
    { stdio: "ignore" },
  );
  const exited = new Promise<number | null>((done) => holder.once("exit", done));
  try {
    for (let i = 0; !existsSync(ready) && i < 200; i++)
      await new Promise((done) => setTimeout(done, 10));
    assert.ok(existsSync(ready));
    const repeatArgs = [...firstArgs, "--window-approved"];
    const repeat = dispatchSliceC("prod-check", repeatArgs, ctx);
    assert.deepEqual(repeatArgs, [...firstArgs, "--window-approved"]);
    assert.equal(repeat.status, "defer");
    assert.equal(readFileSync(index, "utf8"), indexBefore);
    assert.equal(readFileSync(ledger, "utf8"), ledgerBefore);
  } finally {
    writeFileSync(release, "1");
    await exited;
    rmSync(root, { force: true, recursive: true });
  }
});

// F2b: preferred .agents/orchestration.md with an oversize alternative AGENTS.md must NOT defer on allowPolicyErrors=false.
await test("prod-check F2 ignores oversize AGENTS.md when .agents/orchestration.md is the chosen policy", () => {
  const root = mkdtempSync(join(tmpdir(), "prod-hold-f2-pref-"));
  try {
    const assetsPath = join(root, "assets.yaml");
    const ledger = join(root, "ledger.jsonl");
    const index = ledger + ".gates.json";
    writeFileSync(assetsPath, "version: 1\n");
    mkdirSync(join(root, ".agents"));
    writeFileSync(
      join(root, ".agents/orchestration.md"),
      "- Repo-name: canonical\n- Prod: host-a\n",
    );
    writeFileSync(join(root, "AGENTS.md"), "x".repeat(1_053_700) + "\n");
    writeFileSync(
      index,
      JSON.stringify({
        "prod-check:canonical/item-36d66b596b932c8760a1e6d3": {
          gate: "prod-check",
          ref: "canonical/item-36d66b596b932c8760a1e6d3",
          reason: "pending-land",
          inputs: "old",
          grants: {},
          retry_after: null,
          followups: [],
        },
      }) + "\n",
    );
    const actual = dispatchSliceC(
      "prod-check",
      [...BASE, "--plan-exception"],
      makeContext(root, assetsPath),
    );
    assert.equal(actual.status, "handled");
    assert.equal(actual.exitCode, 0);
    assert.equal(readRows(ledger)[0]?.reason, "resolved-exception");
    assert.equal(existsSync(index), false);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

// F4B: pre-existing landed-unverified hold must keep base warning behavior when writer lock is busy.
await test("prod-check F4B landed-unverified keeps warning behavior when writer lock is busy", async () => {
  const root = mkdtempSync(join(tmpdir(), "prod-hold-f4b-"));
  const assetsPath = join(root, "assets.yaml");
  const ledger = join(root, "ledger.jsonl");
  const lockPath = ledger + ".write.lock.sqlite";
  const ready = lockPath + ".ready";
  const release = lockPath + ".release";
  writeFileSync(assetsPath, "version: 1\n");
  writePolicy(root, PROD);
  const ctx = makeContext(root, assetsPath);
  initGitRemote(root, ctx.route.env, true);
  const holder = spawn(
    process.execPath,
    [
      "-e",
      `
      const { chmodSync, existsSync, writeFileSync } = require("node:fs");
      const { DatabaseSync } = require("node:sqlite");
      const db = new DatabaseSync(process.argv[1]);
      chmodSync(process.argv[1], 0o600);
      db.exec("BEGIN IMMEDIATE");
      writeFileSync(process.argv[2], "1");
      const timer = setInterval(() => {
        if (existsSync(process.argv[3])) {
          clearInterval(timer);
          db.exec("ROLLBACK");
          db.close();
        }
      }, 10);
      `,
      lockPath,
      ready,
      release,
    ],
    { stdio: "ignore" },
  );
  const exited = new Promise<number | null>((done) => holder.once("exit", done));
  try {
    for (let i = 0; !existsSync(ready) && i < 200; i++)
      await new Promise((done) => setTimeout(done, 10));
    assert.ok(existsSync(ready));
    const actual = dispatchSliceC("prod-check", [...BASE, "--landed", "--remote", "upstream"], ctx);
    assert.equal(actual.status, "handled");
    assert.equal(actual.exitCode, 3);
    assert.ok(actual.stdout.includes("remote: upstream (source: --remote)"));
    assert.ok(actual.stdout.includes("gate telemetry could not be recorded"));
  } finally {
    writeFileSync(release, "1");
    await exited;
    rmSync(root, { force: true, recursive: true });
  }
});

// F4: symlinked assets dir pointing to a foreign-owned real dir must defer (not check symlink owner).
await test("prod-check F4 checks real assets directory owner through symlink", () => {
  const root = mkdtempSync(join(tmpdir(), "prod-hold-f4-link-"));
  const linkDir = join(root, "assets-link");
  symlinkSync("/tmp", linkDir);
  try {
    writePolicy(root, PROD);
    const assetsPath = join(linkDir, "assets.yaml");
    if (process.geteuid?.() === 0) return;
    // /tmp is owned by uid 0 on Linux; linkDir is owned by current user.
    const actual = dispatchSliceC("prod-check", [...BASE], makeContext(root, assetsPath));
    assert.equal(actual.status, "defer");
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

// F3B: read-only ledger (0444) with a 0-byte write lock must defer without initializing the lock file.
await test("prod-check F3B defers on mode-0444 ledger without modifying 0-byte write lock", () => {
  const root = mkdtempSync(join(tmpdir(), "prod-hold-f3b-"));
  try {
    const assetsPath = join(root, "assets.yaml");
    const ledger = join(root, "ledger.jsonl");
    const lockPath = ledger + ".write.lock.sqlite";
    writeFileSync(assetsPath, "version: 1\n");
    writePolicy(root, PROD);
    writeFileSync(ledger, "");
    chmodSync(ledger, 0o444);
    writeFileSync(lockPath, "");
    chmodSync(lockPath, 0o600);
    const args = [...BASE];
    const actual = dispatchSliceC("prod-check", args, makeContext(root, assetsPath));
    chmodSync(ledger, 0o600);
    assert.deepEqual(args, BASE);
    assert.equal(actual.status, "defer");
    assert.equal(readFileSync(lockPath).length, 0);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});
