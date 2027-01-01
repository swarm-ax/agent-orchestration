import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { PROCESS_HANG_TIMEOUT_MS } from "../../../tooling/process-timeout.fixture.ts";
import { board, runCases } from "./harness.process.test.ts";

const NOW = "2026-12-01T12:00:00Z";
const planMtime = Date.parse(NOW) / 1000;
const PLAN = [
  "## Current state",
  "",
  "| ID | Item | State | Needs owner | Note |",
  "| --- | --- | --- | --- | --- |",
  "| a1 | A | pending | no | café |",
  "",
].join("\n");

const project = { home: { "assets.yaml": "version: 1\n", "plans/p1.md": PLAN }, planMtime };
const overflow = {
  ...project,
  home: {
    ...project.home,
    "plans/p1.md": PLAN.replace(" | Note |", " | Decisions |").replace(
      "café",
      '[{"at":"n","text":"b","m":[1e999,-1e999]}]',
    ),
  },
  mutates: true,
};
const args = ["--json", "--now", NOW];
const publish = [...args, "--publish", "board.json"];

await runCases([
  board("JSON stale plan offers a daily nudge", args, {
    home: { "plans/p1.md": "Owner thread: owner-1\n\n" + PLAN },
    planMtime: planMtime - 172_800,
  }),
  board("JSON nudge claims the same slot and writes matching bytes", [...args, "--nudge"], {
    home: { "plans/p1.md": "Owner thread: owner-1\n\n" + PLAN },
    planMtime: planMtime - 172_800,
    mutates: true,
  }),
  board("JSON truncates a subsecond mtime to match Python's second precision", args, {
    home: { "plans/p1.md": PLAN },
    planMtime: planMtime - 36.000_001,
  }),
  board(
    "JSON --forge-repo shows an explicit repository without reconciliation",
    [...args, "--forge-repo", "acme/widgets"],
    {
      homeDirs: ["plans"],
    },
  ),
  board("JSON matches each row to its own pause scope", args, {
    home: {
      "plans/p1.md": PLAN.replace(
        "## Current state\n",
        '## Current state\n<!-- orch:paused {"item a1":"hold A","ref acme/widgets#2":"hold B"} -->\n',
      )
        .replace(" | Note |", " | PR / issue |")
        .replace("| café |", "| |")
        .concat("| b2 | B | pending | no | acme/widgets#2 |\n"),
    },
    planMtime,
  }),
  board("JSON uses cached issue flow and growth actions without writing", args, {
    home: {
      "assets.yaml": "version: 1\n",
      "plans/p1.md": "Repo: acme/widgets\n\n" + PLAN,
      ".forge-states.json": JSON.stringify({
        _board_issue_flow: {
          "github.com/acme/widgets": {
            ts: NOW,
            days: 7,
            summary: { totals: { opened: 5 }, priorities: {}, streak: 3 },
          },
        },
      }),
    },
    planMtime,
  }),
  board("JSON --publish writes the same bytes and returns the same page", publish, {
    ...project,
    mutates: true,
  }),
  board(
    "JSON fields and exceptions filter the page but not the published report",
    [...publish, "--exceptions", "--fields", "plans,language", "--limit", "2048"],
    { ...project, mutates: true },
  ),
  board(
    "JSON stale cursor returns an action after publishing",
    [...publish, "--cursor", "p1-0000000000000000"],
    { ...project, mutates: true },
  ),
  board("JSON rejects a non-finite decision value after publishing", publish, overflow),
  board(
    "JSON field projection can omit a non-finite decision value",
    [...publish, "--fields", "language"],
    overflow,
  ),
  board("JSON --publish works with an empty plans folder", publish, {
    homeDirs: ["plans"],
    mutates: true,
  }),
  board("JSON --publish errors when the plans folder is missing", publish),
  board("JSON --publish errors with an unwritable target", publish, {
    ...project,
    dirs: ["board.json"],
  }),
  board(
    "JSON --publish errors when the target overlaps plan state",
    [...args, "--publish", "plans/existing.md", "--plans-dir", "plans"],
    { files: { "plans/existing.md": PLAN }, planMtime },
  ),
  board(
    "JSON --all refuses even before reading assets or the clock",
    ["--json", "--all", "--now", "bad timestamp"],
    { home: { "assets.yaml": "not: [valid" } },
  ),
  board(
    "JSON invalid owner returns an action envelope",
    [...args, "--mine", "invalid id"],
    project,
  ),
  board(
    "JSON invalid forge repository returns an action envelope",
    [...args, "--reconcile", "--forge-repo", "not a repo"],
    project,
  ),
  board(
    "JSON --ack-version without an owner returns an action envelope",
    [...args, "--ack-version", "1.0.0"],
    project,
  ),
  board(
    "JSON --nudge with --publish returns an error envelope before writing",
    [...publish, "--nudge"],
    project,
  ),
]);

void test("engine CLI claims a JSON nudge with AO_ALLOW_PYTHON=0", () => {
  const home = mkdtempSync(join(tmpdir(), "board-json-nudge-"));
  try {
    const cli = fileURLToPath(new URL("../../cli.ts", import.meta.url));
    const planDir = join(home, "plans");
    mkdirSync(planDir);
    const plan = join(planDir, "p1.md");
    writeFileSync(plan, "Owner thread: owner-1\n\n" + PLAN);
    utimesSync(plan, planMtime - 172_800, planMtime - 172_800);
    const result = spawnSync(process.execPath, [cli, "board", ...args, "--nudge"], {
      cwd: home,
      encoding: "utf8",
      timeout: PROCESS_HANG_TIMEOUT_MS,
      env: {
        PATH: process.env.PATH,
        HOME: home,
        AGENT_ORCHESTRATION_ASSETS: join(home, "assets.yaml"),
        LANG: "C.UTF-8",
        AO_ENGINE: "ts",
        AO_ALLOW_PYTHON: "0",
      },
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stdout.includes('"summary":"send the listed daily nudges"'), result.stdout);
    assert.equal(
      readFileSync(join(planDir, ".board-nudges.json"), "utf8"),
      '{"days": {"p1": "2026-12-01"}}\n',
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

void test("engine CLI publishes a JSON board with AO_ALLOW_PYTHON=0", () => {
  const root = mkdtempSync(join(tmpdir(), "board-json-flags-"));
  try {
    const cli = fileURLToPath(new URL("../../cli.ts", import.meta.url));
    const oracle = fileURLToPath(
      new URL("../../../../skills/agent-orchestration/scripts/orch.py", import.meta.url),
    );
    const home = join(root, "home");
    const planDir = join(home, "plans");
    mkdirSync(planDir, { recursive: true });
    const plan = join(planDir, "p1.md");
    writeFileSync(plan, PLAN);
    utimesSync(plan, planMtime, planMtime);
    const env = {
      PATH: process.env.PATH,
      HOME: home,
      AGENT_ORCHESTRATION_ASSETS: join(home, "assets.yaml"),
      LANG: "C.UTF-8",
      TZ: process.env.TZ,
      PYTHONDONTWRITEBYTECODE: "1",
    };
    const opts = { cwd: root, env, encoding: "utf8", timeout: PROCESS_HANG_TIMEOUT_MS } as const;
    const expected = spawnSync("python3", [oracle, "board", ...publish], {
      ...opts,
      env: { ...env, _AO_HANDED_OFF: "1" },
    });
    assert.ifError(expected.error);
    assert.equal(expected.status, 0, expected.stderr);
    const target = join(root, "board.json");
    const contents = readFileSync(target, "utf8");
    rmSync(target);
    const actual = spawnSync(process.execPath, [cli, "board", ...publish], {
      ...opts,
      env: { ...env, AO_ENGINE: "ts", AO_ALLOW_PYTHON: "0" },
    });
    assert.ifError(actual.error);
    assert.equal(actual.status, expected.status, actual.stderr);
    assert.equal(actual.stdout, expected.stdout);
    assert.equal(actual.stderr, expected.stderr);
    assert.equal(readFileSync(target, "utf8"), contents);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
