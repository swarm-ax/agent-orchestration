import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { guardDefer } from "../../../tooling/parity/write-guard.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { runBoard } from "./entry.ts";

// Shared differential harness for `board --mine` and `--ack-version` against the checkout's
// `skills/agent-orchestration/scripts/orch.py`. Generated and real-shape suites import from here.
const root = new URL("../../../../", import.meta.url).pathname;
export const skillSrc = join(root, "skills/agent-orchestration");
export const orch = join(skillSrc, "scripts/orch.py");
export const MTIME = new Date("2026-03-04T00:00:00.5Z");
export const NOW = "2026-03-04T05:06:07+00:00";
const SKILL_MD = readFileSync(join(skillSrc, "SKILL.md"), "utf8");
const VERSION_MATCH = pythonRegex(String.raw`^  version:\s*"([0-9]+\.[0-9]+\.[0-9]+)"$`, "m").exec(
  SKILL_MD,
);
export const CURRENT_VERSION = VERSION_MATCH?.[1] ?? "";
assert.ok(CURRENT_VERSION !== "", "SKILL.md version missing");

export const HEAD =
  "| ID | Item | State | PR / issue | Needs owner | After | Updated |\n|---|---|---|---|---|---|---|\n";
export const WIDE_HEAD =
  "| ID | Item | State | PR / issue | Needs owner | Updated | Decisions | Asked at | Rejected decisions |\n|---|---|---|---|---|---|---|---|---|\n";
export const plan = (rows: string[], fields = "", head = HEAD): string =>
  `# Plan\n\n## Current state (rewrite in place)\n\n${fields}\n\n${head}${rows.join("\n")}\n`;
export const row = (id: string, state: string, ref = "", needs = "no"): string =>
  `| ${id} | Item ${id} | ${state} | ${ref} | ${needs} | | |`;
export const wideRow = (
  id: string,
  state: string,
  ref = "",
  needs = "no",
  decisions = "",
  asked = "",
): string => `| ${id} | Item ${id} | ${state} | ${ref} | ${needs} | | ${decisions} | ${asked} | |`;

export const OWNED = {
  "alpha.md": plan(
    [row("a1", "running", "#12"), row("a2", "pending", "#13", "yes: pick a name")],
    "Owner thread: owner-1",
  ),
  "beta.md": plan([row("b1", "pending", "#20", "yes: ship it?")], "Owner thread: owner-2"),
};

export const fp = (question: unknown[]): string =>
  createHash("sha256").update(JSON.stringify(question).replaceAll(",", ", ")).digest("hex");

export const nudges = (
  ownerQuestions: Record<string, unknown>,
  days: Record<string, string> = {},
): string => JSON.stringify({ days, owner_questions: ownerQuestions }) + "\n";

export const versions = (map: Record<string, string>): string => JSON.stringify(map) + "\n";

export type Spec = {
  name: string;
  args: string[];
  assets?: string | null;
  plans?: Record<string, string>;
  links?: Record<string, string>;
  home?: Record<string, string>;
  env?: Record<string, string>;
  now?: string;
  skill?: { version: string; changelog: string };
  defers?: string;
  expectExit?: number;
  mustNotWrite?: boolean;
  stdoutIncludes?: string;
  stdoutExcludes?: string;
  fifo?: string;
};

export function writeFile(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, "utf8");
  utimesSync(path, MTIME, MTIME);
}

function makeSkill(
  dir: string,
  spec: { version: string; changelog: string },
  realScripts: boolean,
): string {
  mkdirSync(join(dir, "references"), { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), `---\nmetadata:\n  version: "${spec.version}"\n---\n`);
  writeFileSync(join(dir, "references/changelog.md"), spec.changelog);
  if (realScripts) {
    cpSync(join(skillSrc, "scripts"), join(dir, "scripts"), { recursive: true });
  } else {
    mkdirSync(join(dir, "scripts"), { recursive: true });
    writeFileSync(join(dir, "scripts/orch.py"), "import sys\nsys.exit(97)\n");
  }
  return join(dir, "scripts/orch.py");
}

function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (base: string, rel: string) => {
    if (!existsSync(base)) {
      const info = lstatSync(base, { throwIfNoEntry: false });
      if (info?.isSymbolicLink() === true) out[rel] = `<link:${readlinkSync(base)}>`;
      return;
    }
    for (const entry of readdirSync(base).sort()) {
      const full = join(base, entry);
      const key = rel === "" ? entry : `${rel}/${entry}`;
      const info = lstatSync(full);
      if (info.isSymbolicLink()) out[key] = `<link:${readlinkSync(full)}>`;
      else if (info.isDirectory()) walk(full, key);
      else if (info.isFIFO()) out[key] = "<fifo>";
      else out[key] = readFileSync(full, "utf8");
    }
  };
  walk(join(dir, "home/plans"), "");
  return out;
}

export function runPair(spec: Spec): void {
  const box = mkdtempSync(join(tmpdir(), "board-owner-"));
  try {
    const [tsBox, pyBox] = [join(box, "ts"), join(box, "py")];
    const tsCli =
      spec.skill === undefined ? orch : makeSkill(join(box, "skill-ts"), spec.skill, false);
    const pyCli =
      spec.skill === undefined ? orch : makeSkill(join(box, "skill-py"), spec.skill, true);
    const build = (side: string, forPy: boolean) => {
      const [home, work] = [join(side, "home"), join(side, "work")];
      mkdirSync(home, { recursive: true });
      mkdirSync(work, { recursive: true });
      const assetsPath = join(home, "assets.yaml");
      if (spec.assets !== null) writeFile(assetsPath, spec.assets ?? "providers: []\n");
      for (const [name, body] of Object.entries(spec.plans ?? {}))
        writeFile(join(home, "plans", name), body);
      for (const [name, target] of Object.entries(spec.links ?? {})) {
        mkdirSync(join(home, "plans"), { recursive: true });
        symlinkSync(target, join(home, "plans", name));
      }
      for (const [name, body] of Object.entries(spec.home ?? {})) writeFile(join(home, name), body);
      if (spec.fifo !== undefined) {
        mkdirSync(join(home, "plans"), { recursive: true });
        assert.equal(spawnSync("mkfifo", [join(home, "plans", spec.fifo)]).status, 0);
      }
      const env: Record<string, string> = {
        PATH: process.env.PATH ?? "",
        HOME: home,
        LANG: "C.UTF-8",
        ...(forPy ? {} : { AO_PYTHON_CLI: tsCli }),
        ...spec.env,
      };
      return { home, work, assetsPath, env };
    };
    const tsSide = build(tsBox, false);
    const args = spec.args.map((a) => a.replaceAll("HOME", tsSide.home));
    if (!args.includes("--now")) args.push("--now", spec.now ?? NOW);
    const before = snapshot(tsBox);
    const actual = guardDefer(["board", ...args], () =>
      runBoard(args, {
        cwd: tsSide.work,
        assetsPath: tsSide.assetsPath,
        home: tsSide.home,
        env: tsSide.env,
      }),
    );
    if (spec.defers !== undefined) {
      assert.equal(actual.status, "defer", JSON.stringify(actual));
      assert.equal(actual.reason, spec.defers);
      assert.deepEqual(snapshot(tsBox), before, "defer must not write");
      return;
    }
    assert.equal(actual.status, "handled", JSON.stringify(actual));
    if (spec.mustNotWrite === true) assert.deepEqual(snapshot(tsBox), before, "must not write");
    const pySide = build(pyBox, true);
    const pyArgs = spec.args.map((a) => a.replaceAll("HOME", pySide.home));
    if (!pyArgs.includes("--now")) pyArgs.push("--now", spec.now ?? NOW);
    const expected = spawnSync("python3", ["-I", pyCli, "board", ...pyArgs], {
      cwd: pySide.work,
      encoding: "utf8",
      env: {
        ...pySide.env,
        AGENT_ORCHESTRATION_ASSETS: pySide.assetsPath,
        PYTHONDONTWRITEBYTECODE: "1",
        _AO_LAUNCHER_PID: String(process.pid),
      },
    });
    const norm = (s: string, side: string) => s.replaceAll(side, "<SIDE>");
    assert.equal(actual.exitCode, expected.status, `${actual.stdout}\n---\n${expected.stdout}`);
    assert.equal(norm(actual.stdout, tsBox), norm(expected.stdout, pyBox));
    assert.equal(norm(actual.stderr, tsBox), norm(expected.stderr, pyBox));
    const withoutLocks = (tree: Record<string, string>) =>
      Object.fromEntries(
        Object.entries(tree).filter(
          ([k]) =>
            !k.endsWith(".lock") &&
            !k.endsWith(".lock.sqlite") &&
            !k.endsWith(".lock.sqlite-journal") &&
            !k.endsWith(".lock.sqlite-wal") &&
            !k.endsWith(".lock.sqlite-shm"),
        ),
      );
    assert.deepEqual(
      withoutLocks(snapshot(tsBox)),
      withoutLocks(snapshot(pyBox)),
      "plans tree (excl. lock files) must match",
    );
    if (spec.expectExit !== undefined) assert.equal(actual.exitCode, spec.expectExit);
    if (spec.stdoutIncludes !== undefined)
      assert.ok(actual.stdout.includes(spec.stdoutIncludes), actual.stdout);
    if (spec.stdoutExcludes !== undefined)
      assert.ok(!actual.stdout.includes(spec.stdoutExcludes), actual.stdout);
  } finally {
    rmSync(box, { recursive: true, force: true });
  }
}
