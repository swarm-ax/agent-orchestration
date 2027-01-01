import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createReadJournal } from "../commands/review/read-journal.ts";
import { coordinatorApproval, coordinatorTarget } from "./ladder-coordinator.ts";
import type { SelectHost } from "./select-host.ts";
import { guarded, type RoutingEnv } from "./types.ts";

function withPlans(
  files: Record<string, string | Uint8Array>,
  fn: (plansDir: string) => void,
  links: Record<string, string> = {},
): void {
  const root = mkdtempSync(join(tmpdir(), "ladder-coord-"));
  const plansDir = join(root, "plans");
  mkdirSync(plansDir, { recursive: true });
  try {
    for (const [name, content] of Object.entries(files)) {
      writeFileSync(join(plansDir, name), content);
    }
    for (const [name, target] of Object.entries(links)) {
      symlinkSync(target, join(plansDir, name));
    }
    fn(plansDir);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const makeHost = (plansDir: string): SelectHost =>
  ({ plansDir, journal: createReadJournal() }) as SelectHost;
const makeEnv = (env: Record<string, string | undefined>): RoutingEnv => ({
  cwd: "/",
  assetsPath: "/assets.yaml",
  repoRoot: "/repo",
  env,
});

const planDoc = (owner: string, extra = "", heading = "## Current state"): string =>
  ["# Plan", "", heading, "", `- Owner thread: ${owner}`, extra, ""].join("\n");

void test("coordinatorApproval matches Python wording", () => {
  assert.equal(
    coordinatorApproval("parent-1", "approve provider switch", "stay on the current provider"),
    "ask coordinator parent-1: approve provider switch; default: stay on the current provider; " +
      "record in plan; keep working; hold irreversible or outward-facing actions",
  );
});

void test("returns coordinator for single open owned plan across t3 and codex harnesses", () => {
  withPlans({ "a.md": planDoc("t-1", "- Reports to: `coord-1`") }, (plansDir) => {
    const host = makeHost(plansDir);
    assert.equal(coordinatorTarget(host, makeEnv({ T3CODE_THREAD_ID: "t-1" }), "t3"), "coord-1");
    assert.equal(coordinatorTarget(host, makeEnv({ CODEX_THREAD_ID: "t-1" }), "codex"), "coord-1");
    assert.equal(
      coordinatorTarget(host, makeEnv({ T3CODE_THREAD_ID: "t-1" }), "claude"),
      undefined,
    );
    assert.equal(coordinatorTarget(host, makeEnv({}), "t3"), undefined);
  });
});

void test("ignores closed, unowned, spanless, and log plans", () => {
  withPlans(
    {
      "open.md": planDoc("t-1", "- Reports to: coord-1"),
      "closed.md": planDoc("t-1", "- Reports to: coord-2\n<!-- orch:closed 2026-06-01 -->"),
      "other.md": planDoc("t-2", "- Reports to: coord-3"),
      "no-span.md": "# No state\n- Owner thread: t-1\n- Reports to: coord-4\n",
      "open.log.md": planDoc("t-1", "- Reports to: coord-5"),
    },
    (plansDir) => {
      const host = makeHost(plansDir);
      assert.equal(coordinatorTarget(host, makeEnv({ T3CODE_THREAD_ID: "t-1" }), "t3"), "coord-1");
    },
  );
});

void test("returns undefined when multiple open owned plans match", () => {
  withPlans(
    {
      "a.md": planDoc("t-1", "- Reports to: coord-1"),
      "b.md": planDoc("t-1", "- Reports to: coord-1"),
    },
    (plansDir) => {
      assert.equal(
        coordinatorTarget(makeHost(plansDir), makeEnv({ T3CODE_THREAD_ID: "t-1" }), "t3"),
        undefined,
      );
    },
  );
  withPlans(
    {
      "a.md": planDoc("t-1", "- Reports to: coord-1"),
      "b.md": planDoc("t-1"),
    },
    (plansDir) => {
      assert.equal(
        coordinatorTarget(makeHost(plansDir), makeEnv({ T3CODE_THREAD_ID: "t-1" }), "t3"),
        undefined,
      );
    },
  );
});

void test("rejects invalid, placeholder, duplicate, and self-referential targets", () => {
  const invalidTargets = [
    "- Reports to: ",
    "- Reports to: <coordinator>",
    "- Reports to: t-1",
    "- Reports to: a,b",
    "- Reports to: a|b",
    "- Reports to: a b",
    `- Reports to: ${"x".repeat(201)}`,
    "- Reports to: coord-1\n- Reports to: coord-2",
  ];
  for (const extra of invalidTargets) {
    withPlans({ "a.md": planDoc("t-1", extra) }, (plansDir) => {
      assert.equal(
        coordinatorTarget(makeHost(plansDir), makeEnv({ T3CODE_THREAD_ID: "t-1" }), "t3"),
        undefined,
        `expected undefined for ${JSON.stringify(extra)}`,
      );
    });
  }
});

void test("fails closed by deferring on non-ASCII thread, non-ASCII target, symlink, or invalid UTF-8", () => {
  withPlans({ "a.md": planDoc("t-1", "- Reports to: coord-1") }, (plansDir) => {
    const res = guarded(() => {
      coordinatorTarget(makeHost(plansDir), makeEnv({ T3CODE_THREAD_ID: "caf\u00e9" }), "t3");
      return { kind: "handled", exitCode: 0, stdout: "", stderr: "" };
    });
    assert.equal(res.kind, "defer");
  });

  withPlans({ "a.md": planDoc("t-1", "- Reports to: caf\u00e9") }, (plansDir) => {
    const res = guarded(() => {
      coordinatorTarget(makeHost(plansDir), makeEnv({ T3CODE_THREAD_ID: "t-1" }), "t3");
      return { kind: "handled", exitCode: 0, stdout: "", stderr: "" };
    });
    assert.equal(res.kind, "defer");
  });

  withPlans(
    {},
    (plansDir) => {
      const res = guarded(() => {
        coordinatorTarget(makeHost(plansDir), makeEnv({ T3CODE_THREAD_ID: "t-1" }), "t3");
        return { kind: "handled", exitCode: 0, stdout: "", stderr: "" };
      });
      assert.equal(res.kind, "defer");
    },
    { "broken.md": "/does/not/exist/plan.md" },
  );

  withPlans({ "bad.md": new Uint8Array([0xff, 0xfe, 0x00]) }, (plansDir) => {
    const res = guarded(() => {
      coordinatorTarget(makeHost(plansDir), makeEnv({ T3CODE_THREAD_ID: "t-1" }), "t3");
      return { kind: "handled", exitCode: 0, stdout: "", stderr: "" };
    });
    assert.equal(res.kind, "defer");
  });
});
