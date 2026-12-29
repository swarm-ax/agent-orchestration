import { spawnSync } from "node:child_process";
import { dirname, isAbsolute } from "node:path";

import type { Env } from "./state-dir.ts";

const PATH_KEYS = [
  "HOME",
  "XDG_CONFIG_HOME",
  "XDG_STATE_HOME",
  "XDG_CACHE_HOME",
  "T3CODE_HOME",
  "AGENT_ORCHESTRATION_ASSETS",
  "GH_CONFIG_DIR",
  "AO_BIN_CACHE_DIR",
];

function check(argv: string[], env: Env, action: string): string {
  const [exe = "", ...args] = argv;
  const result = spawnSync(exe, args, { env, encoding: "utf8", timeout: 10_000 });
  if (result.status !== 0) throw new Error(action);
  return result.stdout;
}

export function serviceEnvironment(env: Env): Env {
  const dirs = check(
    ["/bin/sh", "-c", "command -v gh; command -v node; command -v git; :"],
    env,
    "action: check the executable search path and rerun queue-watch install",
  )
    .split("\n")
    .filter(isAbsolute)
    .map(dirname);
  const paths = Object.fromEntries(
    PATH_KEYS.flatMap((key) => {
      const value = env[key];
      return value === undefined || value === "" ? [] : [[key, value]];
    }),
  );
  return {
    ...paths,
    PATH: [...new Set([...dirs, "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"])].join(
      ":",
    ),
  };
}

export function checkServiceEnvironment(launcher: string, env: Env): void {
  check(
    ["/bin/sh", launcher, "queue-watch", "status", "--help"],
    env,
    "action: run the installed launcher's queue-watch status --help and fix its engine setup",
  );
  check(
    ["gh", "auth", "status"],
    env,
    "action: install gh or run gh auth login with the service's HOME and GH_CONFIG_DIR, then rerun",
  );
}
