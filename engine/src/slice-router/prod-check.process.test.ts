import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../tooling/process-timeout.fixture.ts";
import { dispatchSliceC } from "./slice-c.ts";

// The wall clock stays native only when the caller's zone is the process's.
process.env.TZ = "UTC";
const orch = new URL("../../../skills/agent-orchestration/scripts/orch.py", import.meta.url)
  .pathname;

function restoreSnapshot(before: Record<string, Buffer>, after: Record<string, Buffer>): void {
  for (const file of Object.keys(after))
    if (!Object.hasOwn(before, file)) rmSync(file, { force: true });
  for (const [file, data] of Object.entries(before))
    if (after[file]?.equals(data) !== true) writeFileSync(file, data);
}

function assertWrittenParity(
  cwd: string,
  flags: readonly string[],
  after: Record<string, Buffer>,
  pyEntries: Record<string, Buffer>,
): void {
  const gatesFile = join(cwd, "ledger.jsonl.gates.json");
  const ledgerFile = join(cwd, "ledger.jsonl");
  assert.equal(pyEntries[gatesFile]?.toString("utf8"), after[gatesFile]?.toString("utf8"));
  const hasNow = flags.includes("--now");
  const stripVolatile = (buf: Buffer | undefined) =>
    (buf?.toString("utf8") ?? "")
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const row = JSON.parse(line) as Record<string, unknown>;
        delete row.host_id;
        delete row.idempotency_key;
        if (!hasNow) delete row.ts;
        return row;
      });
  assert.deepEqual(stripVolatile(after[ledgerFile]), stripVolatile(pyEntries[ledgerFile]));
}

function scenario(
  flags: string[],
  {
    policy = "",
    ledger,
    index,
    assets,
    reason,
    action,
    exitCode,
    git = "",
    writes = false,
  }: {
    policy?: string;
    ledger?: string;
    index?: string;
    assets?: string | undefined;
    reason?: string;
    action?: string;
    exitCode?: number;
    git?: "on-default" | "ahead" | "no-default" | "no-remote" | "";
    writes?: boolean;
  } = {},
): void {
  const cwd = mkdtempSync(join(tmpdir(), "prod-check-"));
  try {
    mkdirSync(join(cwd, ".agents"));
    writeFileSync(join(cwd, ".agents/orchestration.md"), policy);
    if (ledger !== undefined) writeFileSync(join(cwd, "ledger.jsonl"), ledger);
    if (index !== undefined) writeFileSync(join(cwd, "ledger.jsonl.gates.json"), index);
    if (assets !== undefined) writeFileSync(join(cwd, "assets.yaml"), assets);
    const env = {
      HOME: cwd,
      PATH: process.env.PATH,
      AGENT_ORCHESTRATION_ASSETS: join(cwd, "assets.yaml"),
      PYTHONDONTWRITEBYTECODE: "1",
      LANG: "C.UTF-8",
      TZ: "UTC",
    };
    if (git !== "") {
      const run = (...argv: string[]) => {
        const result = spawnSync("git", ["-c", "maintenance.auto=0", "-c", "gc.auto=0", ...argv], {
          cwd,
          env,
          encoding: "utf8",
          timeout: PROCESS_HANG_TIMEOUT_MS,
        });
        assert.equal(result.status, 0, result.stderr);
      };
      run("init", "-q", "-b", "main");
      run("config", "maintenance.auto", "false");
      run("config", "gc.auto", "0");
      run(
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "--allow-empty",
        "-qm",
        "Base",
      );
      if (git !== "no-remote") run("remote", "add", "upstream", "./unreachable");
      run("update-ref", "refs/remotes/upstream/main", "HEAD");
      run(
        "symbolic-ref",
        "refs/remotes/upstream/HEAD",
        git === "no-default" ? "refs/heads/main" : "refs/remotes/upstream/main",
      );
      if (git === "ahead")
        run(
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
    const entries = () =>
      Object.fromEntries(
        readdirSync(cwd, { recursive: true, withFileTypes: true })
          .filter((entry) => entry.isFile())
          .map(({ parentPath, name }) => {
            const file = join(parentPath, name);
            return [file, readFileSync(file)];
          }),
      );
    const before = entries();
    const args = [...flags];
    const actual = dispatchSliceC("prod-check", args, {
      cwd,
      route: {
        assets: { preferences: { runtime: { engine: "ts" } } },
        env,
        nativeAvailable: true,
        nodeAvailable: true,
      },
    });
    const after = entries();
    assert.deepEqual(args, flags);
    if (!writes) assert.deepEqual(after, before);
    else {
      assert.ok(readdirSync(cwd).includes("ledger.jsonl.gates.json"));
      restoreSnapshot(before, after);
    }
    const oracle = spawnSync("python3", [orch, "prod-check", ...flags], {
      cwd,
      env,
      encoding: "utf8",
      timeout: PROCESS_HANG_TIMEOUT_MS,
    });
    assert.ifError(oracle.error);
    assert.notEqual(oracle.status, null);
    if (writes && reason === undefined) assertWrittenParity(cwd, flags, after, entries());
    if (exitCode !== undefined) assert.equal(oracle.status, exitCode);
    if (action !== undefined)
      assert.ok((oracle.stdout + oracle.stderr).includes(action), oracle.stdout + oracle.stderr);
    assert.deepEqual(
      actual,
      reason === undefined
        ? {
            status: "handled",
            exitCode: oracle.status,
            stdout: oracle.stdout,
            stderr: oracle.stderr,
          }
        : { status: "defer", reason },
    );
  } finally {
    rmSync(cwd, { force: true, recursive: true });
  }
}

const prod = "- Prod: host-a; deploy/live/*\n";
const target = ["--repo-dir", ".", "--target", "host-a"];
const now = ["--now", "2026-12-20T12:00:00Z"];

for (const checkout of ["--repo", "--repo-dir"]) {
  for (const name of ["host-a", "HOST-A.", "deploy/live/app/backend", "deploy/test/app"]) {
    for (const exception of [false, true]) {
      const production = !name.startsWith("deploy/test");
      const flags = [checkout, ".", "--target", name, ...(exception ? ["--plan-exception"] : [])];
      void test(`generated ${checkout} ${name} exception=${exception}`, () => {
        scenario(flags, {
          policy: prod,
          ...(production && !exception
            ? {
                action: "wait for the carrying PR",
                exitCode: 3,
                writes: true,
              }
            : {}),
        });
      });
    }
  }
}

const emptyPath = {
  action: "requires a non-empty path",
  exitCode: 1,
};

for (const option of ["--target", "--assets", "--repo", "--repo-dir"]) {
  for (const value of ["", "   ", "\t"]) {
    const flags = [option, value, ...(option === "--target" ? [] : ["--target", "host-a"])];
    void test(`generated empty path ${option} ${JSON.stringify(value)}`, () => {
      scenario(flags, emptyPath);
    });
    void test(`generated empty path ${option} ${JSON.stringify(value)} with plan exception`, () => {
      scenario([...flags, "--plan-exception"], { ...emptyPath, policy: prod });
    });
  }
}

for (const [flag, value] of [
  ["--active-incident", " "],
  ["--observation-until", "tomorrow"],
] as const) {
  void test(`generated empty path is rejected before ${flag}`, () => {
    scenario([...target, "--assets", "", flag, value], emptyPath);
  });
}

void test("real-shape checkout with no Prod and absent ledger", () => scenario(target));
void test("real-shape checkout with plain ledger", () =>
  scenario(target, { ledger: '{"event":"usage"}\n' }));
void test("real-shape checkout with malformed ledger", () => scenario(target, { ledger: "{\n" }));
void test("real-shape explicit ledger is rejected by the checkout oracle", () =>
  scenario([...target, "--ledger", "ledger.jsonl"], {
    action: "unrecognized arguments",
    exitCode: 2,
  }));
void test("real-shape missing required target", () => scenario([]));
void test("real-shape missing checkout returns the argparse refusal", () =>
  scenario(["--repo-dir", "does-not-exist", "--target", "host-a"], {
    exitCode: 2,
    action: "is not a directory",
  }));
void test("real-shape missing checkout is rejected before empty incident validation", () =>
  scenario(["--repo-dir", "does-not-exist", "--target", "host-a", "--active-incident", ""], {
    exitCode: 2,
    action: "is not a directory",
  }));
void test("real-shape empty incident", () => scenario([...target, "--active-incident", " "]));
void test("real-shape malformed observation", () =>
  scenario([...target, "--observation-until", "tomorrow"]));
void test("real-shape observation needs an offset", () =>
  scenario([...target, "--observation-until", "2026-12-21T12:00:00"]));
void test("real-shape malformed policy", () =>
  scenario(target, {
    policy: prod + "- Prod: repeated\n",
    action: "repair repo policy",
    exitCode: 3,
    writes: true,
  }));
void test("real-shape landed verification", () =>
  scenario([...target, "--landed"], {
    policy: prod,
    action: "pass a Git checkout",
    exitCode: 3,
    writes: true,
  }));
void test("real-shape landed flag is ignored for an unmatched target", () =>
  scenario([...target, "--landed"]));
void test("real-shape active incident can act directly", () =>
  scenario([...target, "--active-incident", " incident 123 "], {
    policy: prod + "- Prod-changes: direct-on-incident\n",
  }));
void test("real-shape plan exception with a past observation", () =>
  scenario(
    [...target, ...now, "--plan-exception", "--observation-until", "2026-12-20T06:59:59-05:00"],
    { policy: prod },
  ));
void test("real-shape incident remains subject to an observation window", () =>
  scenario(
    [
      ...target,
      ...now,
      "--active-incident",
      "INC-123",
      "--observation-until",
      "2026-12-20T07:00:01-05:00",
    ],
    {
      policy: prod,
      action: "observe until 2026-12-20T07:00:01-05:00",
      exitCode: 3,
      writes: true,
    },
  ));
void test("real-shape explicit observation approval", () =>
  scenario(
    [
      ...target,
      ...now,
      "--plan-exception",
      "--window-approved",
      "--observation-until",
      "2026-12-20T07:00:01-05:00",
    ],
    { policy: prod },
  ));
void test("real-shape production approval needed after plan exception", () =>
  scenario([...target, "--plan-exception"], {
    policy: prod + "- Prod-changes: ask\n",
    action: "authorize the production change",
    exitCode: 3,
    writes: true,
  }));
void test("real-shape production change approved", () =>
  scenario([...target, "--plan-exception", "--change-approved"], {
    policy: prod + "- Prod-changes: ask\n",
  }));
void test("real-shape preferences allow a window override", () =>
  scenario(
    [...target, ...now, "--plan-exception", "--observation-until", "2026-12-20T07:00:01-05:00"],
    { policy: prod, assets: "preferences:\n  prod_window_override: allow\n" },
  ));

const landed = [...target, "--landed"];
for (const [source, policy, assets, flags] of [
  ["flag", prod + "- Prod-remote: origin\n", undefined, ["--remote", "upstream"]],
  ["policy", prod + "- Prod-remote: upstream\n", "preferences:\n  prod_remote: origin\n", []],
  ["asset", prod, "preferences:\n  prod_remote: upstream\n", []],
] as const) {
  void test(`real-shape landed commit uses remote from ${source}`, () =>
    scenario([...landed, ...flags], { policy, assets, git: "on-default" }));
}
void test("real-shape landed proof cannot pass with ahead", () =>
  scenario([...landed, ...now, "--remote", "upstream"], {
    policy: prod,
    git: "ahead",
    action: "run git fetch upstream",
    exitCode: 3,
    writes: true,
  }));
for (const [git, action] of [
  ["no-default", "run git remote set-head upstream --auto"],
  ["no-remote", "remote 'upstream' unavailable"],
] as const) {
  void test(`real-shape landed proof cannot pass with ${git}`, () =>
    scenario([...landed, "--remote", "upstream"], {
      policy: prod,
      git,
      action,
      exitCode: 3,
      writes: true,
    }));
}
void test("real-shape landed shorthand revision is refused by the oracle", () =>
  scenario([...landed, "--remote", "upstream", "--revision", "main"], {
    policy: prod,
    git: "on-default",
    action: "run git fetch upstream",
    exitCode: 3,
    writes: true,
  }));

void test("real-shape non-ASCII assets defer even with an ASCII preference", () =>
  scenario([...target, "--plan-exception"], {
    policy: prod,
    assets: "# café\npreferences:\n  prod_changes: delegate\n",
    reason: "assets need plain ASCII",
  }));
void test("real-shape valid bracket pattern matches without Python", () =>
  scenario([...target, "--plan-exception"], {
    policy: "- Prod: host-[ab]\n",
    action: "delegate with production scope",
  }));
void test("real-shape path separator and question mark matching", () =>
  scenario(["--repo-dir", ".", "--target", "deploy\\live\\new\\app"], {
    policy: "- Prod: deploy/live/old/../?ew/*\n",
    action: "wait for the carrying PR",
    exitCode: 3,
    writes: true,
  }));
void test("real-shape exact end of the observation window passes", () =>
  scenario(
    [...target, ...now, "--plan-exception", "--observation-until", "2026-12-20T07:00:00-05:00"],
    {
      policy: prod,
    },
  ));
