// Sandbox and oracle shared by the `select` differential tests: every case runs the real orch.py
// and the port on the same files. A ranked case must match stdout, stderr and exit code and write
// nothing; a deferred case must hand over to Python, whatever Python then does.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { initHermeticGit } from "../../tooling/git-hermetic.fixture.ts";
import { dispatchSliceA } from "../slice-router/entry.ts";

const root = new URL("../../../", import.meta.url).pathname;
const orch = join(root, "skills/agent-orchestration/scripts/orch.py");

export type Case = {
  name: string;
  command?: "select" | "defer" | "escalate";
  args: string[];
  /** assets.yaml text; `null` writes none. */
  assets: string | null;
  /** More files below the assets directory, and below the working directory. */
  home?: Record<string, string | Uint8Array>;
  files?: Record<string, string>;
  /** Plans whose file names are these Latin-1 bytes, which need not be UTF-8. */
  rawPlans?: Record<string, string>;
  links?: Record<string, string>;
  /** Files below the working directory that nothing may read. */
  locked?: string[];
  git?: boolean;
  assetsAt?: string;
  env?: Record<string, string>;
  /** Files of a second git repository beside the working directory, at `../repo`. */
  repo?: Record<string, string>;
  /** Working directory, appended to `work` as written. */
  cwd?: string;
  /** A required substring in the real Python answer. */
  python?: string;
  /** The guard a deferral must name, where an engine without the change also defers. */
  reason?: string;
};

export const pool = (id: string, ...lines: string[]): string =>
  [`  - id: ${id}`, "    status: ok", ...lines.map((line) => "    " + line)].join("\n");
export const assets = (...rows: string[]): string =>
  ["version: 1", "providers:", ...rows, ""].join("\n");
export const plain = assets(pool("claude"), pool("codex"));
function lay(dir: string, files: Record<string, string | Uint8Array>): void {
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), content);
  }
}

const listing = (dir: string): string =>
  readdirSync(dir, { recursive: true, encoding: "latin1" })
    .sort()
    .map((name) => {
      const path = Buffer.from(join(dir, name), "latin1");
      const stat = lstatSync(path);
      return stat.isFile() && (stat.mode & 0o400) !== 0
        ? name + ":" + readFileSync(path, "base64")
        : name;
    })
    .join("\n");

function inSandbox(
  spec: Case,
  run: (cwd: string, env: Record<string, string | undefined>, sandbox: string) => void,
): void {
  const sandbox = mkdtempSync(join(tmpdir(), "select-parity-"));
  try {
    const home = join(sandbox, "home");
    const cwd = join(sandbox, "work");
    mkdirSync(home);
    mkdirSync(cwd);
    lay(home, spec.assets === null ? {} : { "assets.yaml": spec.assets });
    lay(home, spec.home ?? {});
    lay(cwd, spec.files ?? {});
    for (const [name, text] of Object.entries(spec.rawPlans ?? {})) {
      mkdirSync(join(home, "plans"), { recursive: true });
      writeFileSync(Buffer.from(join(home, "plans", name), "latin1"), text);
    }
    for (const path of spec.locked ?? [])
      chmodSync(Buffer.from(join(cwd, path), spec.rawPlans ? "latin1" : "utf8"), 0);
    for (const [path, target] of Object.entries(spec.links ?? {}))
      symlinkSync(target, join(home, path));
    if (spec.git === true) initHermeticGit(cwd);
    if (spec.repo !== undefined) {
      lay(join(sandbox, "repo"), spec.repo);
      initHermeticGit(join(sandbox, "repo"));
    }
    // Not `join`, which would collapse a `..` the case is about.
    run(
      spec.cwd === undefined ? cwd : `${cwd}/${spec.cwd}`,
      {
        PATH: process.env.PATH,
        HOME: home,
        XDG_STATE_HOME: join(home, "state"),
        AGENT_ORCHESTRATION_ASSETS: `${home}/${spec.assetsAt ?? "assets.yaml"}`,
        LANG: "C.UTF-8",
        PYTHONDONTWRITEBYTECODE: "1",
        ...spec.env,
      },
      sandbox,
    );
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
}

// The product path: the dispatcher resolves the checkout root the ranking reads.
const port = (spec: Case, cwd: string, env: Record<string, string | undefined>) =>
  dispatchSliceA(spec.command ?? "select", spec.args, {
    cwd,
    route: {
      assets: { preferences: { runtime: { engine: "ts" } } },
      env,
      nativeAvailable: true,
      nodeAvailable: true,
    },
  });

// Resolve the interpreter before applying an empty PATH to test a missing Git.
const interpreter = () =>
  execFileSync("python3", ["-I", "-c", "import sys; print(sys.executable)"], {
    encoding: "utf8",
  }).trim();
const oracle = (spec: Case, cwd: string, env: Record<string, string | undefined>) => {
  const python = env.PATH === "" ? interpreter() : "python3";
  return spawnSync(python, ["-I", orch, spec.command ?? "select", ...spec.args], {
    cwd,
    encoding: "utf8",
    env: { ...env, _AO_HANDED_OFF: "1" },
  });
};

export async function compare(ranked: readonly Case[], deferred: readonly Case[]): Promise<void> {
  for (const spec of ranked)
    await test(`ranked: ${spec.name}`, () => {
      inSandbox(spec, (cwd, env, sandbox) => {
        const before = listing(sandbox);
        const actual = port(spec, cwd, env);
        assert.equal(actual.status, "handled", JSON.stringify(actual));
        const expected = oracle(spec, cwd, env);
        if (spec.python !== undefined)
          assert.ok(expected.stdout.includes(spec.python), expected.stdout);
        assert.equal(actual.stdout, expected.stdout);
        assert.equal(actual.stderr, expected.stderr);
        assert.equal(actual.exitCode, expected.status);
        assert.equal(listing(sandbox), before, "the port or the oracle wrote a file");
      });
    });

  for (const spec of deferred)
    await test(`deferred: ${spec.name}`, () => {
      inSandbox(spec, (cwd, env, sandbox) => {
        const before = listing(sandbox);
        const actual = port(spec, cwd, env);
        assert.equal(actual.status, "defer", JSON.stringify(actual));
        assert.equal(Reflect.get(actual, "stdout") ?? "", "");
        assert.equal(Reflect.get(actual, "stderr") ?? "", "");
        assert.equal(listing(sandbox), before);
        if (spec.reason !== undefined) assert.equal(Reflect.get(actual, "reason"), spec.reason);
        if (spec.python !== undefined) {
          const said = oracle(spec, cwd, env);
          assert.ok((said.stdout + said.stderr).includes(spec.python), said.stdout + said.stderr);
        }
      });
    });
}
