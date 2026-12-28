import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { runLedgerCommand } from "../../src/commands-ledger/entry.ts";
import { pythonRegex } from "../../src/parity/regex.ts";

// Differential parity for the `history` listing: orch.py and the port read the same files. A
// handled case matches stdout, stderr and the exit code and neither side changes the tree; a
// deferred case hands over to Python and the port changes nothing.
const root = new URL("../../../", import.meta.url).pathname;
export const orch = join(root, "skills/agent-orchestration/scripts/orch.py");

export type Setup = {
  cacheOff?: true;
  /** Python writes its derived ledger caches for this view; the port writes none. */
  pythonCaches?: true;
  harness?: string;
  home?: Record<string, string | Buffer>;
  links?: Record<string, string>;
  /** assets.yaml as the caller names it, below the assets directory. */
  assetsAt?: string;
};

/** Every entry below `dir` with its bytes or link target. */
function tree(dir: string): string[] {
  return readdirSync(dir, { recursive: true })
    .map(String)
    .sort()
    .map((name) => {
      const path = join(dir, name);
      const info = lstatSync(path);
      if (info.isSymbolicLink()) return `${name} -> ${readlinkSync(path)}`;
      return info.isFile() ? `${name}: ${readFileSync(path, "base64")}` : name;
    });
}

export function inBox(
  setup: Setup,
  run: (home: string, work: string, assets: string) => void,
): void {
  const box = mkdtempSync(join(tmpdir(), "history-port-"));
  try {
    const home = join(box, "home");
    const work = join(box, "work");
    mkdirSync(home);
    mkdirSync(work);
    for (const [name, body] of Object.entries(setup.home ?? {})) {
      mkdirSync(dirname(join(home, name)), { recursive: true });
      writeFileSync(join(home, name), body);
    }
    for (const [name, target] of Object.entries(setup.links ?? {}))
      symlinkSync(target, join(home, name));
    run(home, work, `${home}/${setup.assetsAt ?? "assets.yaml"}`);
  } finally {
    rmSync(box, { recursive: true, force: true });
  }
}

export const environment = (home: string, assets: string): Record<string, string> => ({
  PATH: process.env.PATH ?? "",
  HOME: home,
  AGENT_ORCHESTRATION_ASSETS: assets,
  LANG: "C.UTF-8",
  PYTHONDONTWRITEBYTECODE: "1",
});

type TestCase = [name: string, args: string[], setup: Setup];

export async function testHistory(handled: TestCase[], deferred: TestCase[]): Promise<void> {
  for (const [name, args, setup] of handled) {
    await test(`history answers: ${name}`, () => {
      inBox(setup, (home, work, assetsPath) => {
        const env = environment(home, assetsPath);
        if (setup.cacheOff) env.AO_LEDGER_CACHE = "0";
        if (setup.harness !== undefined) env.AGENT_ORCHESTRATION_HARNESS = setup.harness;
        const before = tree(home);
        const actual = runLedgerCommand("history", args, { cwd: work, assetsPath, env });
        assert.equal(actual.status, "handled", JSON.stringify(actual));
        assert.deepEqual(tree(home), before);
        const expected = spawnSync("python3", ["-I", orch, "history", ...args], {
          cwd: work,
          env,
          encoding: "utf8",
        });
        assert.deepEqual(
          [actual.exitCode, actual.stdout, actual.stderr],
          [expected.status, expected.stdout, expected.stderr],
        );
        const derived = pythonRegex(String.raw`^ledger\.jsonl\.[a-z-]+-cache\.json:`);
        assert.deepEqual(
          tree(home).filter((entry) => !(setup.pythonCaches && derived.test(entry))),
          before,
        );
        assert.deepEqual(tree(work), []);
      });
    });
  }

  for (const [name, args, setup] of deferred) {
    await test(`history defers: ${name}`, () => {
      inBox(setup, (home, work, assetsPath) => {
        const before = tree(home);
        const env = environment(home, assetsPath);
        if (setup.cacheOff) env.AO_LEDGER_CACHE = "0";
        const actual = runLedgerCommand("history", args, { cwd: work, assetsPath, env });
        assert.equal(actual.status, "defer", JSON.stringify(actual));
        assert.deepEqual(tree(home), before);
        assert.deepEqual(tree(work), []);
      });
    });
  }
}
