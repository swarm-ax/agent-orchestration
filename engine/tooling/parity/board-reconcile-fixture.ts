import assert from "node:assert/strict";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { type BoardCommandResult, runBoard } from "../../src/commands/board/entry.ts";
import { tree } from "../../src/slice-router/host-shape/tree.ts";
import { type Fault, PYTHON, withFault } from "./fixtures/board-reconcile-faults.ts";
import { guardDefer } from "./write-guard.ts";

const orch = fileURLToPath(
  new URL("../../../skills/agent-orchestration/scripts/orch.py", import.meta.url),
);
export const NOW = "2026-03-20T12:00:00+00:00";
const MTIME = new Date("2026-03-20T11:00:00Z");

export const plan = (repo: string, rows: string[], header = ""): string =>
  [
    "# Plan",
    "",
    ...(repo === "" ? [] : [`Repo: ${repo}`, ""]),
    "## Current state",
    "",
    ...(header === "" ? [] : [header, ""]),
    "### Items",
    "",
    "| ID | Item | State | PR / issue | Needs owner | Updated |",
    "| --- | --- | --- | --- | --- | --- |",
    ...rows,
    "",
  ].join("\n");

export const row = (id: string, state: string, ref: string, updated = ""): string =>
  `| ${id} | Item ${id} | ${state} | ${ref} | no | ${updated} |`;

export const ghStub = (body: string): string =>
  `#!/usr/bin/env node\nconst args = process.argv.slice(2);\nconst q = (args.find((a) => a.startsWith("query=")) || "").slice(6);\n${body}\n`;

export type Fixture = {
  plans?: Record<string, string>;
  assets?: string;
  cache?: string;
  ledger?: string;
  archivedLedger?: string;
  nudges?: string;
  forgeLock?: string;
  nudgesKind?: "dir" | "symlink";
  gh?: string;
  mtime?: Date;
  env?: Record<string, string>;
  prepare?: (home: string) => void;
  fault?: Fault;
};

type Pair = {
  tsRes: BoardCommandResult;
  pyRes: SpawnSyncReturns<string>;
  tsCache: string | undefined;
  pyCache: string | undefined;
  tsNudges: string | undefined;
  pyNudges: string | undefined;
  tsVersions: string | undefined;
  pyVersions: string | undefined;
  tsLockExists: boolean;
  pyLockExists: boolean;
  tsPublish: string | undefined;
  pyPublish: string | undefined;
  tsHome: string;
  pyHome: string;
};

export function runPair(args: string[], fixture: Fixture): Pair {
  const mk = (tag: string) => {
    const box = mkdtempSync(join(tmpdir(), `board-rec-${tag}-`));
    const home = join(box, "home");
    const work = join(box, "work");
    const bin = join(box, "bin");
    mkdirSync(join(home, "plans"), { recursive: true });
    mkdirSync(work);
    mkdirSync(bin);
    writeFileSync(join(bin, "gh"), fixture.gh ?? "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    chmodSync(join(bin, "gh"), 0o755);
    const assetsPath = join(home, "assets.yaml");
    if (fixture.assets !== undefined) writeFileSync(assetsPath, fixture.assets);
    if (fixture.cache !== undefined) writeFileSync(join(home, ".forge-states.json"), fixture.cache);
    if (fixture.forgeLock !== undefined)
      writeFileSync(join(home, ".forge-states.json.lock.sqlite"), fixture.forgeLock, {
        mode: 0o600,
      });
    if (fixture.ledger !== undefined) writeFileSync(join(home, "ledger.jsonl"), fixture.ledger);
    if (fixture.archivedLedger !== undefined)
      writeFileSync(join(home, "ledger.jsonl.archive-0000000000000001"), fixture.archivedLedger);
    if (fixture.nudgesKind === "dir") mkdirSync(join(home, "plans", ".board-nudges.json"));
    else if (fixture.nudgesKind === "symlink") {
      const target = join(home, "nudges-target.json");
      writeFileSync(target, fixture.nudges ?? '{"days":{}}\n');
      symlinkSync(target, join(home, "plans", ".board-nudges.json"));
    } else if (fixture.nudges !== undefined)
      writeFileSync(join(home, "plans", ".board-nudges.json"), fixture.nudges);
    for (const [name, text] of Object.entries(fixture.plans ?? {})) {
      const p = join(home, "plans", name);
      writeFileSync(p, text);
      const m = fixture.mtime ?? MTIME;
      utimesSync(p, m, m);
    }
    const env = {
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      HOME: home,
      LANG: "C.UTF-8",
      ...fixture.env,
    };
    fixture.prepare?.(home);
    return { box, home, work, assetsPath, env };
  };
  const tsBox = mk("ts");
  const pyBox = mk("py");
  try {
    const before = fixture.fault === undefined ? tree(tsBox.box) : undefined;
    const tsRes = withFault(tsBox.home, fixture.fault, () =>
      guardDefer(["board", ...args], () =>
        runBoard(args, {
          cwd: tsBox.work,
          assetsPath: tsBox.assetsPath,
          home: tsBox.home,
          env: { ...tsBox.env, AO_ALLOW_PYTHON: "0" },
        }),
      ),
    );
    if (tsRes.status === "defer" && before !== undefined) assert.deepEqual(tree(tsBox.box), before);
    const pyArgs =
      fixture.fault === undefined
        ? ["-I", orch, "board", ...args]
        : ["-I", "-c", PYTHON, fixture.fault, orch, "board", ...args];
    const pyRes = spawnSync("python3", pyArgs, {
      cwd: pyBox.work,
      encoding: "utf8",
      env: {
        ...pyBox.env,
        AGENT_ORCHESTRATION_ASSETS: pyBox.assetsPath,
        PYTHONDONTWRITEBYTECODE: "1",
      },
    });
    const readOpt = (p: string) => (existsSync(p) ? readFileSync(p, "utf8") : undefined);
    return {
      tsRes,
      pyRes,
      tsCache: readOpt(join(tsBox.home, ".forge-states.json")),
      pyCache: readOpt(join(pyBox.home, ".forge-states.json")),
      tsNudges:
        fixture.nudgesKind !== undefined
          ? undefined
          : readOpt(join(tsBox.home, "plans", ".board-nudges.json")),
      pyNudges:
        fixture.nudgesKind !== undefined
          ? undefined
          : readOpt(join(pyBox.home, "plans", ".board-nudges.json")),
      tsVersions: readOpt(join(tsBox.home, "plans", ".skill-versions.json")),
      pyVersions: readOpt(join(pyBox.home, "plans", ".skill-versions.json")),
      tsLockExists: existsSync(join(tsBox.home, ".forge-states.json.lock.sqlite")),
      pyLockExists: existsSync(join(pyBox.home, ".forge-states.json.lock.sqlite")),
      tsPublish: readOpt(join(tsBox.work, "out.json")),
      pyPublish: readOpt(join(pyBox.work, "out.json")),
      tsHome: tsBox.home,
      pyHome: pyBox.home,
    };
  } finally {
    for (const box of [tsBox.box, pyBox.box]) {
      try {
        chmodSync(join(box, "home"), 0o700);
      } catch {
        // already removed
      }
      rmSync(box, { recursive: true, force: true });
    }
  }
}

export const openStates = (created: string): string => `
  console.log(JSON.stringify({ data: { repository: {
    r1: { issueState: "OPEN", createdAt: "${created}", body: "" },
  }}}));`;
export const flowReply = (created: string): string => `
  console.log(JSON.stringify({ data: {
    repository: { openIssues: { totalCount: 1 } },
    search: { issueCount: 1, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [
      { __typename: "Issue", number: 1, state: "OPEN", createdAt: "${created}", closedAt: null, body: "", labels: { nodes: [] } },
    ] },
  }}));`;
export const forge = (states: string, flow = "process.exit(1);"): string =>
  ghStub(`if (q.includes("issueOrPullRequest")) {${states}}
else if (q.includes("ISSUE_ADVANCED")) {${flow}}
else process.exit(1);`);

/** A defer leaves the fixture as it was, so the router can hand the run to Python. */
export function assertCleanDefer(args: string[], fixture: Fixture, name: string): void {
  const res = runPair(args, fixture);
  assert.equal(res.tsRes.status, "defer", name);
  assert.equal(res.pyRes.status, 0, `${name}: Python answers`);
  assert.equal(res.tsCache, fixture.cache, `${name}: cache must not be written`);
  assert.equal(res.tsLockExists, false, `${name}: lock file must not be created`);
}

export function assertParity(args: string[], fixture: Fixture, name: string): string {
  const res = runPair(args, fixture);
  assert.equal(res.tsRes.status, "handled", name);
  assert.equal(res.tsRes.exitCode, res.pyRes.status, name);
  assert.equal(
    res.tsRes.stdout.replaceAll(res.tsHome, "<HOME>"),
    res.pyRes.stdout.replaceAll(res.pyHome, "<HOME>"),
    name,
  );
  assert.equal(res.tsRes.stderr, res.pyRes.stderr, name);
  assert.equal(res.tsCache, res.pyCache, name);
  assert.equal(res.tsNudges, res.pyNudges, name);
  assert.equal(res.tsVersions, res.pyVersions, name);
  assert.equal(
    res.tsPublish?.replaceAll(res.tsHome, "<HOME>"),
    res.pyPublish?.replaceAll(res.pyHome, "<HOME>"),
    name,
  );
  return res.pyRes.stdout;
}

export const PREFERENCE = "version: 1\npreferences: {board: {reconcile: true}}\n";

export const ALPHA = { "a.md": plan("acme/widgets", [row("a1", "pending", "#1")]) };
