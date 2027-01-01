import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { dirname, join, resolve } from "node:path";
import process from "node:process";

import { holdingLockDb } from "../../../src/commands/shared/lock-db.ts";
import { acquireVerifySlot, lowerPriorityLocally } from "../../local-priority.ts";
import { defaultScratchRoot } from "../../scratch-dir.ts";
import { bwrapWorks, inBox, REFUSAL, type Boxed } from "./box.ts";
import {
  compareRuns,
  type Expected,
  type Pair,
  type PhaseResult,
  type Snapshot,
} from "./case-snapshot.ts";
import { snapshot, UNREAD } from "./tree.ts";

export interface TwinCase {
  readonly name: string;
  readonly argv: readonly string[];
  readonly expected: Expected;
  readonly files?: Readonly<Record<string, string>>;
  readonly git?: boolean;
  readonly ledgerLocks?: boolean;
  readonly ledgerCache?: false;
  readonly forge?: string;
}

interface Engine {
  readonly command: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly source?: string;
}

const ROOT = resolve(import.meta.dirname, "../../../..");
const SKILL = "skills/agent-orchestration";
const LEDGER = "home/.config/agent-orchestration/ledger.jsonl";
const PATH = `${dirname(process.execPath)}:/usr/local/bin:/usr/bin:/bin`;
const GIT_CONFIG = { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
const GH = `#!${process.execPath}
const { appendFileSync, readFileSync } = require("node:fs");
const { spawnSync } = require("node:child_process");
const stdin = readFileSync(0);
const argv = readFileSync("/proc/self/cmdline").toString("latin1").split("\\0").slice(2, -1);
appendFileSync(process.env.TWIN_FORGE_LOG, JSON.stringify({ argv, stdin: stdin.toString("base64") }) + "\\n");
const reply = spawnSync("/bin/sh", [process.env.TWIN_FORGE_REPLY, ...process.argv.slice(2)], {
  input: stdin, stdio: ["pipe", "inherit", "inherit"],
});
process.exitCode = reply.status ?? 1;
`;
const VETO = '#!/bin/sh\n: > "$TWIN_BRIDGE"\nexit 97\n';
const PYTHON_PATHS = [
  ...new Set(
    PATH.split(":")
      .flatMap((dir) => ["python", "python3"].map((name) => join(dir, name)))
      .filter(fs.existsSync)
      .map((path) => fs.realpathSync(path)),
  ),
];

function command(exe: string, args: string[], cwd: string, home: string): string {
  const date = "2026-01-01T00:00:00Z";
  const env = {
    PATH,
    HOME: home,
    LANG: "C.UTF-8",
    GIT_AUTHOR_DATE: date,
    GIT_COMMITTER_DATE: date,
    ...GIT_CONFIG,
  };
  const out = spawnSync(exe, args, { cwd, env, encoding: "utf8", timeout: 25_000 });
  if (out.status !== 0)
    throw new Error(`${exe} ${args[0]}: ${out.error?.message ?? out.stderr.trim().split("\n")[0]}`);
  return out.stdout.trim();
}

function fixture(row: TwinCase, dir: string) {
  const seed = join(dir, "fixture");
  const [home, work] = [join(seed, "home"), join(seed, "work")];
  const [config, state] = [
    join(home, ".config/agent-orchestration"),
    join(home, ".local/state/agent-orchestration"),
  ];
  for (const folder of [config, state, work]) fs.mkdirSync(folder, { recursive: true });

  let revisions: Record<string, string> = {};
  if (row.git === true) {
    const git = (args: string[]) => command("git", args, work, home);
    const commit = [
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "--allow-empty",
      "-qm",
    ];
    git(["init", "-q", "-b", "main"]);
    git([...commit, "base"]);
    git(["remote", "add", "origin", "https://github.com/example/fixture.git"]);
    git(["update-ref", "refs/remotes/origin/main", "HEAD"]);
    git(["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
    git([...commit, "head"]);
    revisions = { base: git(["rev-parse", "origin/main"]), head: git(["rev-parse", "HEAD"]) };
  }
  const tokens = { home, work, config, state, ...revisions };
  const substitute = (value: string) =>
    Object.entries(tokens).reduce(
      (text, [key, rendered]) => text.replaceAll(`{${key}}`, rendered),
      value,
    );
  for (const [path, contents] of Object.entries(row.files ?? {})) {
    if (!/^(home|work)\//u.test(path) || path.split("/").some((part) => part === ".."))
      throw new Error(`invalid fixture path ${path}; put files under home/ or work/`);
    fs.mkdirSync(dirname(join(seed, path)), { recursive: true });
    fs.writeFileSync(join(seed, path), substitute(contents));
  }
  // Start all sides with the same initialized lock databases. Different SQLite builds
  // stamp different library versions into a newly created file.
  if (row.ledgerLocks === true) {
    for (const name of ["reviews", "write"]) {
      const path = join(seed, LEDGER) + "." + name + ".lock.sqlite";
      fs.writeFileSync(path, "", { mode: 0o600, flag: "wx" });
      holdingLockDb(path, () => undefined);
    }
  }
  fs.mkdirSync(join(dir, "veto"));
  fs.writeFileSync(join(dir, "veto/python3"), VETO, { mode: 0o700 });
  fs.symlinkSync("python3", join(dir, "veto/python"));
  fs.writeFileSync(join(dir, "gh"), GH, { mode: 0o700 });
  fs.writeFileSync(join(dir, "forge-reply"), row.forge ?? "exit 1\n");
  fs.writeFileSync(
    join(dir, "bridge.py"),
    'import pathlib, sys\nimport os\npathlib.Path(os.environ["TWIN_BRIDGE"]).touch()\nsys.exit(97)\n',
  );
  return { seed, home, work, argv: row.argv.map(substitute), ledgerCache: row.ledgerCache };
}

type Fixture = ReturnType<typeof fixture>;

function runSide(dir: string, setup: Fixture, label: string, engine: Engine): Pair {
  const root = join(dir, label);
  const tmp = join(dir, `${label}-tmp`);
  fs.cpSync(setup.seed, root, { recursive: true });
  fs.mkdirSync(tmp);
  const log = join(tmp, "forge.jsonl");
  const mark = join(tmp, "bridge");
  const bridge = engine.source === undefined ? "" : join(engine.source, "engine/bridge.py");
  const veto = label !== "python" && engine.source !== undefined;
  const env = {
    HOME: setup.home,
    PATH: `${veto ? join(dir, "veto") + ":" : ""}${dir}:${PATH}`,
    LANG: "C.UTF-8",
    AO_HOST_ID: "case-fixture",
    ...(setup.ledgerCache === false ? { AO_LEDGER_CACHE: "0" } : {}),
    AO_NO_DAEMON: "1",
    AO_ALLOW_PYTHON: "0",
    AO_PYTHON_CLI: join(dir, "bridge.py"),
    ...GIT_CONFIG,
    ...engine.env,
    TWIN_FORGE_LOG: log,
    TWIN_FORGE_REPLY: join(dir, "forge-reply"),
    TWIN_BRIDGE: mark,
  };
  const boxed: Boxed = {
    cwd: setup.work,
    env,
    command: [...engine.command, ...setup.argv],
    words: [dir, ...(engine.source === undefined ? [] : [engine.source]), ...setup.argv],
  };
  const binds = [
    [setup.home, join(root, "home")],
    [setup.work, join(root, "work")],
    ...(veto && fs.existsSync(bridge) ? [[bridge, join(dir, "bridge.py")] as const] : []),
    ...(veto ? PYTHON_PATHS.map((at) => [at, join(dir, "veto/python3")] as const) : []),
  ] as const;
  const capture = () => {
    const transient = snapshot(tmp);
    const files = [...transient].filter(([path]) => path !== "forge.jsonl" && path !== "bridge");
    return new Map([
      ...snapshot(root),
      ...files.map(([path, entry]) => [join("tmp", path), entry] as const),
    ]);
  };
  const run = (): Snapshot => {
    fs.writeFileSync(log, "");
    fs.rmSync(mark, { force: true });
    const before = capture();
    const outcome = inBox({ root, tmp }, binds, boxed, 30_000);
    const after = capture();
    const entry = after.get(LEDGER);
    const ledger =
      entry?.kind === "file" && entry.digest !== UNREAD
        ? fs.readFileSync(join(root, LEDGER), "latin1")
        : undefined;
    const forge = fs.readFileSync(log, "latin1");
    return { ...outcome, before, after, ledger, forge, bridge: fs.existsSync(mark) };
  };
  return [run(), run()];
}

interface CaseResults {
  base: string;
  results: { name: string; phases: readonly PhaseResult[] }[];
}

export function runCases(
  rows: readonly TwinCase[],
  baseRef: string,
  overrides?: {
    readonly base: Engine;
    readonly candidate: Engine;
    readonly python: Engine;
  },
): CaseResults {
  lowerPriorityLocally();
  if (!bwrapWorks()) throw new Error(REFUSAL);
  const slot = acquireVerifySlot("replay");
  try {
    const suite = fs.mkdtempSync(join(defaultScratchRoot(), "ao-twin-cases-"));
    try {
      const base = overrides
        ? baseRef
        : command(
            "git",
            ["rev-parse", "--verify", "--end-of-options", `${baseRef}^{commit}`],
            ROOT,
            suite,
          );
      const sides = overrides ?? archivedEngines(base, suite);
      const results = rows.map((row, index) => {
        const dir = join(suite, `row-${index}`);
        const setup = fixture(row, dir);
        const python = runSide(dir, setup, "python", sides.python);
        const old = runSide(dir, setup, "base", sides.base);
        const candidate = runSide(dir, setup, "candidate", sides.candidate);
        return { name: row.name, phases: compareRuns(row.expected, python, old, candidate) };
      });
      return { base, results };
    } finally {
      fs.rmSync(suite, { recursive: true, force: true });
    }
  } finally {
    slot.release();
  }
}

function archivedEngines(base: string, suite: string) {
  const archive = join(suite, "source.tar");
  const old = join(suite, "source");
  fs.mkdirSync(old);
  command(
    "git",
    ["archive", `--output=${archive}`, base, "engine", SKILL, ".claude-plugin"],
    ROOT,
    suite,
  );
  command("tar", ["-xf", archive, "-C", old], ROOT, suite);
  const ts = (root: string): Engine => ({
    command: [process.execPath, join(root, "engine/src/cli.ts")],
    env: { AO_ENGINE: "ts", AO_SKILL_DIR: join(root, SKILL) },
    source: root,
  });
  return {
    base: ts(old),
    candidate: ts(ROOT),
    python: {
      command: ["python3", "-IB", join(old, SKILL, "scripts/orch.py")],
      env: { AO_ENGINE: "python", _AO_HANDED_OFF: "1" },
      source: old,
    },
  };
}
