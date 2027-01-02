import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { guardDefer } from "../../../tooling/parity/write-guard.ts";
import { comparable, putFile } from "../../../tooling/test-fixtures/lock-files.fixture.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { runPlansReopen, type PlansEnv } from "./entry.ts";

// Differential parity for `plan close`: each case lays the same files into two sandboxes, runs the
// real orch.py in one and the TypeScript port in the other, and compares exit code, stdout,
// stderr and the whole file tree (kind, mode, bytes). A `defers` case must hand over to Python,
// write nothing and leak no descriptor; the oracle is not run for it.
const root = new URL("../../../../", import.meta.url).pathname;
const oracle = process.env.ORCH_BIN ?? "";
const orch =
  oracle !== ""
    ? { file: oracle, lead: [] as string[] }
    : { file: "python3", lead: [join(root, "skills/agent-orchestration/scripts/orch.py")] };
const python = dirname(execFileSync("which", ["python3"], { encoding: "utf8" }).trim());
const PATH = `${python}:/bin`;
export type Case = {
  name: string;
  args: string[];
  files?: Record<string, string | Buffer>;
  home?: Record<string, string>;
  setup?: (work: string, home: string) => void;
  path?: string;
  defers?: boolean;
  /** Keys in `p.md.dispatch.json` that TS intentionally retires beyond frozen Python (`#3475`). */
  retiredThreadKeys?: readonly string[];
};
type Tree = Record<string, string>;
const content = (path: string): string => {
  try {
    return comparable(path, readFileSync(path).toString("latin1"));
  } catch {
    return "<unreadable>";
  }
};
/** Every entry below `dir`: kind, mode and content (or link target), so any stray write shows. */
function tree(dir: string): Tree {
  const taken: Tree = {};
  const visit = (name: string): void => {
    const info = lstatSync(join(dir, name));
    const mode = (info.mode & 0o7777).toString(8);
    if (info.isSymbolicLink()) taken[name] = `link ${readlinkSync(join(dir, name))}`;
    else if (info.isDirectory()) {
      taken[name] = `dir ${mode}`;
      for (const entry of readdirSync(join(dir, name)).sort()) visit(join(name, entry));
    } else if (info.isFile()) taken[name] = `file ${mode} ${content(join(dir, name))}`;
    else taken[name] = "special";
  };
  for (const name of readdirSync(dir).sort()) visit(name);
  return taken;
}
function build(spec: Pick<Case, "files" | "home" | "setup">): {
  dir: string;
  home: string;
  work: string;
} {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "plans-close-")));
  const [home, work] = [join(dir, "home"), join(dir, "work")];
  mkdirSync(home);
  mkdirSync(work);
  for (const [parent, files] of [
    [home, spec.home ?? {}],
    [work, spec.files ?? {}],
  ] as const)
    for (const [name, body] of Object.entries(files)) {
      mkdirSync(dirname(join(parent, name)), { recursive: true });
      putFile(join(parent, name), body);
    }
  spec.setup?.(work, home);
  return { dir, home, work };
}
function release(dir: string): void {
  chmodSync(dir, 0o755);
  for (const entry of readdirSync(dir, { withFileTypes: true }))
    if (entry.isDirectory()) release(join(dir, entry.name));
  rmSync(dir, { recursive: true, force: true });
}
const envOf = (box: { work: string; home: string }, path: string | undefined = PATH): PlansEnv => ({
  cwd: box.work,
  assetsPath: join(box.home, "assets.yaml"),
  home: box.home,
  repoRoot: box.work,
  env: { PATH: path },
});
const openFds = (): number => readdirSync("/proc/self/fd").length;
const SECOND = pythonRegex(String.raw`\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\+00:00`);
const stamps = (text: string): string => text.split(SECOND).join("<stamp>");
const SPAWN = { encoding: "utf8", timeout: 20000 } as const;

type Variant = { umask?: number; tz?: string };
function runOracle(box: { work: string; home: string }, args: string[], variant: Variant = {}) {
  const env = {
    PATH,
    HOME: box.home,
    XDG_CONFIG_HOME: join(box.home, ".config"),
    XDG_STATE_HOME: join(box.home, ".local", "state"),
    AGENT_ORCHESTRATION_ASSETS: join(box.home, "assets.yaml"),
    LANG: "C.UTF-8",
    PYTHONDONTWRITEBYTECODE: "1",
    ...(variant.tz === undefined ? {} : { TZ: variant.tz }),
  };
  const mask = (variant.umask ?? 0o022).toString(8);
  const lead = ["-c", `umask ${mask}; exec "$@"`, "sh", orch.file, ...orch.lead, "plan"];
  return spawnSync("sh", [...lead, ...args], { ...SPAWN, cwd: box.work, env });
}
/** Runs the case on both sides; the variant sets the oracle's umask and zone (the port reads neither). */
export function compare(spec: Case, variant: Variant = {}): void {
  const [mine, theirs] = [build(spec), build(spec)];
  const before = process.umask(variant.umask ?? 0o022);
  try {
    const sub = (box: { work: string }): string[] =>
      spec.args.map((arg) => arg.replaceAll("<work>", box.work));
    const [fds, snapshot] = [openFds(), [tree(mine.home), tree(mine.work)]];
    const args = sub(mine);
    const actual = guardDefer(["plan", ...args], () => runPlansReopen(args, envOf(mine)));
    assert.equal(openFds(), fds, "must not leak a descriptor");
    if (spec.defers === true) {
      assert.equal(actual.status, "defer", JSON.stringify(actual));
      assert.deepEqual([tree(mine.home), tree(mine.work)], snapshot, "a deferral must not write");
      return;
    }
    assert.equal(actual.status, "handled", JSON.stringify(actual));
    const expected = runOracle(theirs, sub(theirs), variant);
    // Without --now both read their own clock: only the seconds they stamp may differ.
    const clock = !spec.args.some((arg) => arg.startsWith("--now"));
    const same = (text: string, box: { dir: string }): string => {
      const shown = text.replaceAll(box.dir, "<sandbox>");
      return clock ? stamps(shown) : shown;
    };
    assert.equal(same(actual.stdout, mine), same(expected.stdout, theirs));
    assert.equal(actual.stderr, expected.stderr);
    assert.equal(actual.exitCode, expected.status);
    const [left, right] = [tree(mine.work), tree(theirs.work)];
    const norm = (found: Tree): Tree =>
      Object.fromEntries(Object.entries(found).map(([key, text]) => [key, same(text, mine)]));
    const [leftNorm, rightNorm] = [norm(left), norm(right)];
    const [leftDispatch, rightDispatch] = [
      leftNorm["p.md.dispatch.json"],
      rightNorm["p.md.dispatch.json"],
    ];
    if (
      spec.retiredThreadKeys !== undefined &&
      leftDispatch !== undefined &&
      rightDispatch !== undefined
    ) {
      const prefix = "file 600 ";
      const actualBook = JSON.parse(leftDispatch.slice(prefix.length)) as Record<
        string,
        Record<string, unknown>
      >;
      const oracleBook = JSON.parse(rightDispatch.slice(prefix.length)) as Record<
        string,
        Record<string, unknown>
      >;
      for (const k of spec.retiredThreadKeys) {
        assert.equal(actualBook[k]?.retired, "item closed");
        assert.equal(oracleBook[k]?.retired, undefined);
        oracleBook[k] = { ...oracleBook[k], retired: "item closed" };
      }
      assert.deepEqual(actualBook, oracleBook);
      leftNorm["p.md.dispatch.json"] = rightDispatch;
    }
    assert.deepEqual(leftNorm, rightNorm);
    assert.deepEqual(tree(mine.home), tree(theirs.home));
  } finally {
    process.umask(before);
    release(mine.dir);
    release(theirs.dir);
  }
}
