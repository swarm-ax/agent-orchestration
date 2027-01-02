import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  accessSync,
  constants,
  readdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { runPlansItem } from "./entry.ts";
import { type Case, NOW, plan, row, runCases } from "./item-harness.process.test.ts";

const active = "| a | First | in progress | #1 | no | child |  |  |  |";
const launch = "launch-" + "1".repeat(32);
const bound = { item: "a", step: "review", state: "pending", thread: "child", run: "r" };
const key =
  "complete-" + createHash("sha256").update('["a", "child", "r"]').digest("hex").slice(0, 32);
const saved = { item: "a", thread: "child", step: "r", state: "in progress", target: "done" };
const complete = (
  name: string,
  receipts?: object,
  more: string[] = [],
  extra: Partial<Case> = {},
): Case => ({
  name: "complete event " + name,
  args: ["p.md", "a", "--complete-event", "r", "--thread", "child", "--state", "done", ...NOW],
  files: {
    "p.md": plan([active, ...more]),
    ...(receipts && { "p.md.dispatch.json": JSON.stringify(receipts) }),
  },
  ...extra,
});

await runCases([
  complete("preserves astral text in another item’s receipt", {
    [launch]: { ...bound, item: "b", state: "pending 🚀𠀀" },
  }),
  complete("missing canonical column", undefined, [], {
    files: { "p.md": plan([active]).replace("| Note |", "| Extra |") },
    defers: true,
    reason: "unsupported Items table",
  }),
  complete("creates receipt and rewrites plan", undefined, [row("b", "Next")]),
  complete("reports bound worker", { [launch]: bound }),
  complete("advances successor", { [launch]: bound }, [row("b", "Next", "pending", "no", "a")]),
  complete("rejects wrong run", { [launch]: { ...bound, run: "different" } }),
  complete("recovers interrupted write", { [key]: saved }),
  complete("does not overwrite later edits", { [key]: { ...saved, applied: true } }),
  complete("rejects changed target", { [key]: { ...saved, target: "pending" } }),
  complete("retires unanswered launch", {
    [launch]: { item: "a", step: "next", state: "pending" },
  }),
  complete(
    "non-ASCII state and escaped run",
    { [launch]: { ...bound, run: "a%2Fb", state: "en revisión" } },
    [],
    {
      args: [
        "p.md",
        "a",
        "--complete-event=a%2Fb",
        "--thread=child",
        "--state=done: revisión",
        ...NOW,
      ],
    },
  ),
  complete("stale interrupted receipt", { [key]: { ...saved, state: "pending" } }),
  complete("unassigned thread", undefined, [], {
    args: ["p.md", "a", "--thread", "other", "--state", "done", "--complete-event", "r", ...NOW],
  }),
  complete("unknown fields", { [launch]: { ...bound, extra: 1 } }, [], { defers: true }),
  complete("unreadable receipt", undefined, [], { dir: "p.md.dispatch.json", defers: true }),
  complete("unmodeled receipt", { ["milestone-" + "2".repeat(32)]: {} }, [], { defers: true }),
  complete("mixed dispatch", undefined, [], {
    args: ["p.md", "a", "--dispatch", "x", "--complete-event", "r"],
    defers: true,
  }),
  complete("item pause with foreign ref on another row", undefined, [], {
    files: {
      "p.md": plan(
        [active, row("b", "Next", "pending").replace(" | #1 | ", " | org/repo#42 | ")],
        ["Owner thread: t-1", '<!-- orch:paused {"item b":"wait"} -->'],
      ),
    },
  }),
  complete("ref pause holds matching row", undefined, [], {
    files: {
      "p.md": plan(
        [active, row("b", "Next", "pending").replace(" | #1 | ", " | org/repo#42 | ")],
        ["Owner thread: t-1", '<!-- orch:paused {"ref org/repo#42":"wait"} -->'],
      ),
    },
  }),
  complete("ref pause strips URL credentials in action", undefined, [], {
    files: {
      "p.md": plan(
        [active, row("b", "Next", "pending").replace(" | #1 | ", " | org/repo#9 | ")],
        [
          "Owner thread: t-1",
          '<!-- orch:paused {"ref https://user:secret@github.com/org/repo/pull/9":"wait"} -->',
        ],
      ),
    },
  }),
  complete("ref pause invalid URL prints placeholder", undefined, [], {
    files: {
      "p.md": plan(
        [active, row("b", "Next", "pending").replace(" | #1 | ", " | https://[bad | ")],
        ["Owner thread: t-1", '<!-- orch:paused {"ref https://[bad":"wait"} -->'],
      ),
    },
  }),
  complete("ref pause identical invalid bracketed URL prints placeholder", undefined, [], {
    files: {
      "p.md": plan(
        [active, row("b", "Next", "pending").replace(" | #1 | ", " | https://row-user@[bad]/x | ")],
        ["Owner thread: t-1", '<!-- orch:paused {"ref https://row-user@[bad]/x":"wait"} -->'],
      ),
    },
  }),
  complete("repeated --complete-event, --state, and --now use last values", undefined, [], {
    args: [
      "p.md",
      "a",
      "--complete-event",
      "old",
      "--complete-event",
      "r",
      "--thread",
      "child",
      "--state",
      "pending",
      "--state",
      "done",
      "--now",
      "garbage",
      ...NOW,
    ],
  }),
  complete("repeated --thread still defers because argparse appends it", undefined, [], {
    args: [
      "p.md",
      "a",
      "--complete-event",
      "r",
      "--thread",
      "child",
      "--thread",
      "other",
      "--state",
      "done",
      ...NOW,
    ],
    defers: true,
    reason: "repeated flag",
  }),
]);

void test("Python and TypeScript completions preserve both rows and both receipts", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "complete-race-"));
  const env = {
    HOME: cwd,
    PATH: process.env.PATH,
    AGENT_ORCHESTRATION_ASSETS: join(cwd, "assets.yaml"),
    _AO_HANDED_OFF: "1",
  };
  const path = join(cwd, "p.md");
  const args = (id: string) => [
    "p.md",
    id,
    "--complete-event",
    "r",
    "--state",
    "done",
    "--thread",
    "child",
    ...NOW,
  ];
  const oracle = new URL("../../../../skills/agent-orchestration/scripts/orch.py", import.meta.url)
    .pathname;
  const entry = new URL("./entry.ts", import.meta.url).href;
  const script = `import {runPlansItem} from ${JSON.stringify(entry)};
    const cwd=process.cwd();
    const answer=runPlansItem(process.argv.slice(1), {cwd,home:cwd,repoRoot:cwd,assetsPath:process.env.AGENT_ORCHESTRATION_ASSETS,env:process.env});
    if(answer.status!=="handled"||answer.exitCode!==0)throw new Error(JSON.stringify(answer));`;
  try {
    writeFileSync(path, plan([active, active.replace("| a |", "| b |")]));
    const results = await Promise.allSettled([
      promisify(execFile)("python3", [oracle, "item", ...args("a")], { cwd, env, timeout: 15000 }),
      promisify(execFile)(process.execPath, ["--input-type=module", "-e", script, ...args("b")], {
        cwd,
        env,
        timeout: 15000,
      }),
    ]);
    for (const result of results) if (result.status === "rejected") throw result.reason;
    assert.equal(readFileSync(path, "utf8").split("| done |").length, 3);
    const book = JSON.parse(readFileSync(path + ".dispatch.json", "utf8")) as Record<
      string,
      { item: string; applied: boolean }
    >;
    assert.deepEqual(
      Object.values(book)
        .filter((r) => r.applied)
        .map((r) => r.item)
        .sort(),
      ["a", "b"],
    );
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

void test("unreadable completion plan defers before locking", () => {
  const cwd = mkdtempSync(join(tmpdir(), "complete-mode-"));
  try {
    const path = join(cwd, "p.md");
    writeFileSync(path, plan([active]), { mode: 0 });
    try {
      accessSync(path, constants.R_OK);
      return;
    } catch {
      /* Enforced by this host. */
    }
    const result = runPlansItem(complete("mode").args, {
      cwd,
      home: cwd,
      assetsPath: join(cwd, "assets.yaml"),
      repoRoot: cwd,
      env: {},
    });
    assert.equal(result.status, "defer");
    assert.equal(result.reason.startsWith("handler failed:"), false);
    assert.deepEqual(readdirSync(cwd), ["p.md"]);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

void test("completion plan symlink loop matches Python for bare name and defers for explicit path", () => {
  const cwd = mkdtempSync(join(tmpdir(), "complete-eloop-"));
  try {
    symlinkSync(join(cwd, "p.md"), join(cwd, "p.md"));
    const bare = runPlansItem(complete("eloop").args, {
      cwd,
      home: cwd,
      assetsPath: join(cwd, "assets.yaml"),
      repoRoot: cwd,
      env: {},
    });
    assert.equal(bare.status, "handled");
    assert.equal(bare.exitCode, 1);
    assert.ok(bare.stdout.includes("use a readable plan file"));

    const explicitArgs = complete("eloop").args.map((arg) => (arg === "p.md" ? "./p.md" : arg));
    const explicit = runPlansItem(explicitArgs, {
      cwd,
      home: cwd,
      assetsPath: join(cwd, "assets.yaml"),
      repoRoot: cwd,
      env: {},
    });
    assert.equal(explicit.status, "defer");
    assert.equal(explicit.reason.startsWith("handler failed:"), false);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
