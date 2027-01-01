import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../tooling/process-timeout.fixture.ts";
import { runDispatchCheck } from "./entry.ts";
import { requireNoPause } from "./pause-check.ts";

const root = new URL("../../../", import.meta.url).pathname;
const oracle = join(root, "skills/agent-orchestration/scripts/orch.py");

function snapshotTree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    try {
      out[name] = readFileSync(full, "utf8");
    } catch {
      for (const child of readdirSync(full).sort()) {
        out[`${name}/${child}`] = readFileSync(join(full, child), "utf8");
      }
    }
  }
  return out;
}

const VALID_SIDECAR = (threadRef: string): string =>
  JSON.stringify({
    repo: "pears",
    threads: [
      {
        id: "t-1",
        ref: threadRef,
        state: "running",
        role: "implementer",
      },
    ],
  });

const BASE_PLAN = [
  "## Current state",
  "- Repo: acme/pears",
  "| ID | Item | State | PR / issue | Needs owner |",
  "| --- | --- | --- | --- | --- |",
  "| A | Water | pending | #12 | no |",
  "| B | Prune | pending | #99 | no |",
  "| C | Plan item | pending | plan:paused-work | no |",
  "Note: mentions task-prose and 42 in prose only.",
];

const dispatchCases: {
  name: string;
  ref: string;
  records: Record<string, string>;
  sidecar?: string;
  held: boolean;
  oracleAction?: string;
}[] = [
  {
    name: "plan ref unrelated to paused item",
    ref: "plan:my-work",
    records: { "item A": "wait" },
    held: false,
  },
  {
    name: "plan ref unrelated to whole-plan pause",
    ref: "plan:my-work",
    records: { plan: "wait" },
    held: false,
  },
  {
    name: "plan ref actually paused by row",
    ref: "plan:paused-work",
    records: { "item C": "wait" },
    held: true,
    oracleAction: "hold item p/C until the owner resumes it",
  },
  {
    name: "plan ref actually paused by ref record",
    ref: "plan:my-work",
    records: { "ref plan:my-work": "wait" },
    held: true,
    oracleAction: "hold ref p/plan:my-work until the owner resumes it",
  },
  {
    name: "issue URL unrelated to paused ref",
    ref: "https://github.com/acme/pears/issues/42",
    records: { "ref acme/pears#99": "wait" },
    held: false,
  },
  {
    name: "issue URL actually paused by ref record",
    ref: "https://github.com/acme/pears/issues/42",
    records: { "ref acme/pears#42": "wait" },
    held: true,
    oracleAction: "hold ref p/acme/pears#42 until the owner resumes it",
  },
  {
    name: "short forge ref unrelated to paused ref",
    ref: "acme/pears#42",
    records: { "ref acme/pears#99": "wait" },
    held: false,
  },
  {
    name: "short forge ref actually paused by bare record in plan repo",
    ref: "acme/pears#12",
    records: { "ref #12": "wait" },
    held: true,
    oracleAction: "hold ref p/#12 until the owner resumes it",
  },
  {
    name: "valid sidecar with unrelated thread does not block",
    ref: "github.com/acme/pears#42",
    records: { "item A": "wait" },
    sidecar: VALID_SIDECAR("github.com/acme/pears#12"),
    held: false,
  },
  {
    name: "valid sidecar with matching thread stays held",
    ref: "github.com/acme/pears#12",
    records: { "item A": "wait" },
    sidecar: VALID_SIDECAR("github.com/acme/pears#12"),
    held: true,
    oracleAction: "hold item p/A until the owner resumes it",
  },
  {
    name: "invalid sidecar stays deferred like Python PauseStateError",
    ref: "github.com/acme/pears#42",
    records: { "item A": "wait" },
    sidecar: "{}",
    held: true,
  },
];

for (const spec of dispatchCases) {
  await test(`live pause-check dispatch-check: ${spec.name}`, () => {
    const box = mkdtempSync("/tmp/pause-check-live-");
    try {
      const home = join(box, "home");
      const work = join(box, "work");
      mkdirSync(join(home, "plans"), { recursive: true });
      mkdirSync(work);
      writeFileSync(
        join(home, "plans/p.md"),
        [...BASE_PLAN, `<!-- orch:paused ${JSON.stringify(spec.records)} -->`, ""].join("\n"),
      );
      if (spec.sidecar !== undefined) {
        writeFileSync(join(home, "plans/p.threads.json"), spec.sidecar);
      }
      const before = snapshotTree(home);
      const args = [
        "--ref",
        spec.ref,
        "--selection",
        "sel-1",
        "--now",
        "2026-03-02T12:00:00+00:00",
      ];
      const assetsPath = join(home, "assets.yaml");
      const actual = runDispatchCheck(args, { cwd: work, repoRoot: work, assetsPath });
      assert.deepEqual(snapshotTree(home), before, "dispatch-check must not write to home");

      const env = {
        PATH: "/usr/local/bin:/usr/bin:/bin",
        HOME: home,
        AGENT_ORCHESTRATION_ASSETS: assetsPath,
        LANG: "C.UTF-8",
        PYTHONDONTWRITEBYTECODE: "1",
        AO_LEDGER_CACHE: "0",
        _AO_HANDED_OFF: "1",
      };
      const expected = spawnSync("python3", [oracle, "dispatch-check", ...args], {
        cwd: work,
        env,
        encoding: "utf8",
        input: "",
        timeout: PROCESS_HANG_TIMEOUT_MS,
      });

      // A hold with a known action is answered natively; an unreadable sidecar stays with Python.
      if (spec.held && spec.oracleAction === undefined) {
        assert.equal(actual.status, "defer");
        assert.equal(actual.reason, "a plan may pause this ref");
      } else {
        assert.equal(actual.status, "handled");
        assert.equal(actual.stdout, expected.stdout);
        assert.equal(actual.stderr, expected.stderr);
        assert.equal(actual.exitCode, expected.status);
        if (spec.oracleAction !== undefined)
          assert.equal(actual.stdout, `action: ${spec.oracleAction}\n`);
      }
      assert.deepEqual(snapshotTree(home), before, "Python must not write to home either");
    } finally {
      rmSync(box, { recursive: true, force: true });
    }
  });
}

await test("non-refOnly callers with ref-derived number/label use clearOfRef parity", () => {
  const box = mkdtempSync("/tmp/pause-check-select-");
  try {
    const plans = join(box, "plans");
    mkdirSync(plans, { recursive: true });
    writeFileSync(
      join(plans, "p.md"),
      [...BASE_PLAN, '<!-- orch:paused {"item A":"wait"} -->', ""].join("\n"),
    );
    writeFileSync(join(plans, "p.threads.json"), VALID_SIDECAR("github.com/acme/pears#12"));
    // Prose mention, basename of item-paused plan, plan:<stem>, and unrelated issue URL all clear.
    assert.doesNotThrow(() => requireNoPause(plans, "task-prose", undefined, "task-prose"));
    assert.doesNotThrow(() => requireNoPause(plans, "p", undefined, "p"));
    assert.doesNotThrow(() => requireNoPause(plans, "plan:my-work", undefined, "plan:my-work"));
    assert.doesNotThrow(() =>
      requireNoPause(plans, "https://github.com/acme/pears/issues/42", "42", undefined),
    );
    // Actually paused refs still throw.
    assert.throws(() => requireNoPause(plans, "github.com/acme/pears#12", "12", undefined), {
      message: "a plan may pause this ref",
    });
    writeFileSync(
      join(plans, "p.md"),
      [...BASE_PLAN, '<!-- orch:paused {"item C":"wait"} -->', ""].join("\n"),
    );
    assert.throws(() => requireNoPause(plans, "plan:paused-work", undefined, "plan:paused-work"), {
      message: "a plan may pause this ref",
    });
    // Whole-plan pause still holds its own basename.
    writeFileSync(
      join(plans, "p.md"),
      [...BASE_PLAN, '<!-- orch:paused {"plan":"wait"} -->', ""].join("\n"),
    );
    assert.throws(() => requireNoPause(plans, "p", undefined, "p"), {
      message: "a plan may pause this ref",
    });
    // Explicit extra context beyond ref keeps the conservative fallback.
    assert.throws(() => requireNoPause(plans, "other", "12", undefined), {
      message: "a plan may pause this ref",
    });
  } finally {
    rmSync(box, { recursive: true, force: true });
  }
});
