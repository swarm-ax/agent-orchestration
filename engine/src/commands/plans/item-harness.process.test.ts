import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { guardDefer } from "../../../tooling/parity/write-guard.ts";
import { comparable } from "../shared/lock-files.process.test.ts";
import { runPlansItem, type PlansEnv } from "./entry.ts";

// Differential harness for the `item` forms ported here: identical sandboxes run the real orch.py and the
// TypeScript handler, comparing exit code, stdout, stderr and the file tree. A `defers` case asserts status
// "defer" and no writes without calling orch.py.
const root = new URL("../../../../", import.meta.url).pathname;
const oracle = process.env.ORCH_BIN ?? "";
const orch =
  oracle !== ""
    ? { file: oracle, lead: [] as string[] }
    : { file: "python3", lead: [join(root, "skills/agent-orchestration/scripts/orch.py")] };
const python = dirname(execFileSync("which", ["python3"], { encoding: "utf8" }).trim());
const PATH = `${python}:/bin`;

export const NOW = ["--now", "2026-02-03T04:05:06.123456+02:00"];
export const HEAD =
  "| ID | Item | State | PR / issue | Needs owner | Threads | Note | After | Updated |";
export const SEP = "| --- | --- | --- | --- | --- | --- | --- | --- | --- |";

export const row = (
  id: string,
  title: string,
  state = "pending",
  owner = "no",
  after = "",
): string => `| ${id} | ${title} | ${state} | #1 | ${owner} |  |  | ${after} |  |`;
export const plan = (
  rows: string[],
  extra = ["Owner thread: t-1"],
  head = HEAD,
  sep = SEP,
): string =>
  [
    "# Plan",
    "",
    "## Current state",
    ...extra,
    "",
    head,
    sep,
    ...rows,
    "",
    "## History",
    "- x",
    "",
  ].join("\n");

export type Case = {
  name: string;
  args: string[];
  files?: Record<string, string | Uint8Array>;
  home?: Record<string, string>;
  defers?: boolean;
  /** With `defers`: text the deferral reason must contain. */
  reason?: string;
  /** `[name, target]`: a symbolic link made beside the plan. */
  link?: [string, string];
  /** Runs from the home folder, where the plan is kept, instead of the work folder. */
  cwd?: "home";
  /** Runs with no home folder in the environment. */
  noHome?: true;
  /** A directory made beside the plan. */
  dir?: string;
  /** Extra environment variables. */
  env?: Record<string, string>;
  /** The work folder becomes a git checkout whose `origin` is this URL. */
  git?: string;
};
type Box = { dir: string; home: string; work: string };
function build(c: Case): Box {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "item-ready-")));
  const [home, work] = [join(dir, "home"), join(dir, "work")];
  mkdirSync(home);
  mkdirSync(work);
  for (const [name, body] of Object.entries(c.home ?? {})) {
    mkdirSync(dirname(join(home, name)), { recursive: true });
    writeFileSync(join(home, name), body);
  }
  for (const [name, body] of Object.entries(c.files ?? {})) writeFileSync(join(work, name), body);
  if (c.link !== undefined) symlinkSync(c.link[1], join(work, c.link[0]));
  if (c.dir !== undefined) mkdirSync(join(work, c.dir));
  if (c.git !== undefined) {
    execFileSync("git", ["init", "-q", work]);
    execFileSync("git", ["-C", work, "remote", "add", "origin", c.git]);
  }
  return { dir, home, work };
}
function tree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of readdirSync(dir, { recursive: true }).map(String).sort()) {
    const info = lstatSync(join(dir, name));
    if (info.isFile())
      out[name] =
        `${(info.mode & 0o7777).toString(8)} ${comparable(name, readFileSync(join(dir, name)).toString("latin1"))}`;
  }
  return out;
}
const envOf = (
  box: Box,
  place?: "home",
  noHome?: true,
  extra?: Record<string, string>,
): PlansEnv => ({
  cwd: place === "home" ? box.home : box.work,
  assetsPath: join(box.home, "assets.yaml"),
  home: noHome === true ? "" : box.home,
  repoRoot: box.work,
  env: { PATH, ...extra },
});

const oracleRun = (c: Case, refBox: Box) =>
  spawnSync(orch.file, [...orch.lead, "item", ...c.args], {
    cwd: c.cwd === "home" ? refBox.home : refBox.work,
    encoding: "utf8",
    env: {
      HOME: refBox.home,
      PATH,
      ...c.env,
      AGENT_ORCHESTRATION_ASSETS: join(refBox.home, "assets.yaml"),
      _AO_HANDED_OFF: "1",
    },
  });

export async function runCases(cases: readonly Case[]): Promise<void> {
  for (const c of cases) {
    await test(c.name, { timeout: 10000 }, () => {
      const [box, refBox] = [build(c), build(c)];
      try {
        if (c.defers === true) {
          const before = [tree(box.home), tree(box.work)];
          const res = guardDefer(["item", ...c.args], () =>
            runPlansItem(c.args, envOf(box, c.cwd, c.noHome, c.env)),
          );
          assert.equal(res.status, "defer", JSON.stringify(res));
          if (c.reason !== undefined)
            assert.ok(JSON.stringify(res).includes(c.reason), JSON.stringify(res));
          assert.deepEqual([tree(box.home), tree(box.work)], before);
          // A route deferral stands for a line the oracle prints, so the oracle must print one.
          if (c.reason === "decision route")
            assert.ok(
              oracleRun(c, refBox)
                .stdout.split("\n")
                .some((l) => l.startsWith("decision route: ")),
            );
          return;
        }
        const py = oracleRun(c, refBox);
        const ts = guardDefer(["item", ...c.args], () =>
          runPlansItem(c.args, envOf(box, c.cwd, c.noHome, c.env)),
        );
        assert.equal(ts.status, "handled", JSON.stringify(ts));
        // The JSON page names the plan's real path, which differs between the two sandboxes.
        const same = (text: string, b: Box): string => text.replaceAll(b.work, "<work>");
        assert.equal(same(ts.stdout, box), same(py.stdout, refBox));
        assert.equal(ts.exitCode, py.status, `${py.stdout}\n${py.stderr}`);
        assert.equal(ts.stderr, py.stderr);
        assert.deepEqual(tree(box.work), tree(refBox.work));
        assert.deepEqual(tree(box.home), tree(refBox.home));
      } finally {
        rmSync(box.dir, { recursive: true, force: true });
        rmSync(refBox.dir, { recursive: true, force: true });
      }
    });
  }
}
