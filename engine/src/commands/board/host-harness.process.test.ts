import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { guardDefer } from "../../../tooling/parity/write-guard.ts";
import { runBoard } from "./entry.ts";

// `board` on a host with assets, against `python3 -I orch.py board`: a report the engine answers is
// Python's byte for byte; a section Python would add defers, and the engine writes nothing. Python
// writes its derived `ledger.jsonl.backlog-cache.json`, which it validates on every read, so the
// engine's writes are compared before the oracle runs.
const root = new URL("../../../../", import.meta.url).pathname;
const orch = join(root, "skills/agent-orchestration/scripts/orch.py");
const MTIME = new Date("2026-03-04T00:00:00.5Z");
export const NOW = "2026-03-04T05:06:07+00:00";

export const HEAD =
  "| ID | Item | State | PR / issue | Needs owner | After | Updated |\n|---|---|---|---|---|---|---|\n";
export const plan = (rows: string[], fields = ""): string =>
  `# Plan\n\n## Current state (rewrite in place)\n\n${fields}\n\n${HEAD}${rows.join("\n")}\n`;
export const row = (id: string, state: string, ref = "", needs = "no"): string =>
  `| ${id} | Item ${id} | ${state} | ${ref} | ${needs} | | |`;
export const PLANS = {
  "alpha.md": plan(
    [row("a1", "running", "acme/widgets#12"), row("a2", "pending", "#13", "yes: pick")],
    "Owner thread: owner-1",
  ),
  "beta.md": plan([row("b1", "done", "#90"), row("b2", "landed")]),
};
const ASSETS = "providers: []\n";
export type Spec = {
  name: string;
  args?: string[];
  /** Files beside assets.yaml; `plans/x.md` are the plans. */
  home?: Record<string, string>;
  assets?: string | null;
  plans?: Record<string, string>;
  env?: Record<string, string>;
  now?: string;
  git?: boolean;
  /** A `touch -d` date for every plan, to the nanosecond; `utimesSync` stops at microseconds. */
  touched?: string;
  work?: Record<string, string>;
  /** The defer reason; without it the report must match Python's. */
  defers?: string;
  /** Python's report must show this: the case under test is real. */
  python?: string;
  /** Plan files that are links to another name in the folder. */
  links?: Record<string, string>;
};

const files = (dir: string): string[] =>
  readdirSync(dir, { recursive: true, encoding: "utf8" })
    .sort()
    .map((name) => {
      try {
        return name + "\n" + readFileSync(join(dir, name), "latin1");
      } catch {
        return name;
      }
    });

function write(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, "latin1");
  utimesSync(path, MTIME, MTIME);
}

function summaryName(work: string): string {
  const common = realpathSync(join(work, ".git"));
  return `.worktrees-${createHash("sha256").update(common).digest("hex")}.json`;
}

function writeHomeEntry(home: string, work: string, name: string, text: string): void {
  const isSummary = name === "SUMMARY";
  const target = join(home, isSummary ? summaryName(work) : name);
  const body =
    isSummary && text.includes('"placeholder"')
      ? text.replace(
          '"placeholder"',
          JSON.stringify(
            createHash("sha256")
              .update(realpathSync(join(work, ".git")))
              .digest("hex"),
          ),
        )
      : text;
  write(target, body);
  if (isSummary) chmodSync(target, 0o600);
}

function touchPlans({ touched, plans }: Spec, dir: string): void {
  if (touched === undefined) return;
  for (const name of Object.keys(plans ?? {}))
    assert.equal(spawnSync("touch", ["-d", touched, join(dir, name)]).status, 0);
}

export function check(spec: Spec): void {
  const box = mkdtempSync(join(tmpdir(), "board-host-"));
  try {
    const home = join(box, "home");
    const work = join(box, "work");
    mkdirSync(home);
    mkdirSync(work);
    const env = {
      PATH: process.env.PATH,
      HOME: home,
      LANG: "C.UTF-8",
      ...spec.env,
    };
    if (spec.git === true)
      assert.equal(
        spawnSync("git", ["init", "-q", work], { env: { ...env, GIT_CONFIG_NOSYSTEM: "1" } })
          .status,
        0,
      );
    const assetsPath = join(home, "assets.yaml");
    if (spec.assets !== null) write(assetsPath, spec.assets ?? ASSETS);
    for (const [name, text] of Object.entries(spec.plans ?? {}))
      write(join(home, "plans", name), text);
    touchPlans(spec, join(home, "plans"));
    for (const [name, target] of Object.entries(spec.links ?? {}))
      symlinkSync(target, join(home, "plans", name));
    for (const [name, text] of Object.entries(spec.home ?? {}))
      writeHomeEntry(home, work, name, text);
    for (const [name, text] of Object.entries(spec.work ?? {})) write(join(work, name), text);
    const args = (spec.args ?? []).map((arg) => arg.replace("HOME", home));
    args.push("--now", spec.now ?? NOW);
    const before = files(box);
    const actual = guardDefer(["board", ...args], () =>
      runBoard(args, { cwd: work, assetsPath, home, env }),
    );
    assert.deepEqual(files(box), before, "board must not write");
    if (spec.defers !== undefined) {
      assert.ok(actual.status === "defer", JSON.stringify(actual));
      assert.equal(actual.reason, spec.defers);
      if (spec.python === undefined) return;
    }
    const expected = spawnSync("python3", ["-I", orch, "board", ...args], {
      cwd: work,
      encoding: "utf8",
      env: {
        ...env,
        AGENT_ORCHESTRATION_ASSETS: assetsPath,
        PYTHONDONTWRITEBYTECODE: "1",
        // Python's own answer, as the launcher's child gives it: no hand-off to scripts/orch.
        _AO_LAUNCHER_PID: String(process.pid),
      },
    });
    if (spec.defers !== undefined) {
      assert.ok(expected.stdout.includes(spec.python ?? ""), expected.stdout);
      return;
    }
    assert.equal(actual.status, "handled", JSON.stringify(actual));
    // The engine names `orch worktrees`; the unchanged Python reader still names `orch.py`.
    const named = expected.stdout.replaceAll("orch.py worktrees", "orch worktrees");
    assert.equal(actual.stdout, named);
    assert.equal(actual.stderr, expected.stderr);
    assert.equal(actual.exitCode, expected.status);
    assert.ok(expected.stdout.includes(spec.python ?? ""), expected.stdout);
  } finally {
    rmSync(box, { recursive: true, force: true });
  }
}
