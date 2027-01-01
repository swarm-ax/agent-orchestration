import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { PROCESS_HANG_TIMEOUT_MS } from "../../tooling/process-timeout.fixture.ts";
import type { Outcome } from "./host-shape/tree.ts";

type KeyedHost = {
  base: string;
  box: string;
  env: Record<string, string>;
  cleanup: () => void;
  runPython: (argv: string[], cwd: string) => Outcome;
};

export function createKeyedHost(): KeyedHost {
  const base = mkdtempSync(join(tmpdir(), "keyed-coverage-"));
  const box = join(base, "box");
  const home = join(box, "home");
  const bin = join(base, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "gh"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const env: Record<string, string> = {
    PATH: `${bin}:/usr/local/bin:/usr/bin:/bin`,
    HOME: home,
    XDG_STATE_HOME: join(home, ".local/state"),
    XDG_CONFIG_HOME: join(home, ".config"),
    LANG: "C.UTF-8",
    T3CODE_THREAD_ID: "t-1",
  };

  const orch = join(import.meta.dirname, "../../../skills/agent-orchestration/scripts/orch.py");
  function runPython(argv: string[], cwd: string): Outcome {
    const run = spawnSync("python3", ["-I", "-B", orch, ...argv], {
      cwd,
      env: { ...env, AO_ENGINE: "python" },
      encoding: "utf8",
      timeout: PROCESS_HANG_TIMEOUT_MS,
    });
    if (run.error !== undefined) throw run.error;
    return { code: run.status, stdout: run.stdout, stderr: run.stderr };
  }

  const cleanup = (): void => rmSync(base, { recursive: true, force: true });
  return { base, box, env, runPython, cleanup };
}
