import { existsSync, realpathSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import process from "node:process";

export type Env = Readonly<Record<string, string | undefined>>;

export function stateDir(env: Env): string | undefined {
  const xdg = env["XDG_STATE_HOME"] ?? "";
  const home = env["HOME"] ?? "";
  const state = isAbsolute(xdg) ? xdg : isAbsolute(home) ? join(home, ".local", "state") : "";
  return state === "" ? undefined : join(state, "agent-orchestration", "queue-watch");
}

function canonical(path: string): string {
  const tail: string[] = [];
  let current = resolve(path);
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) return resolve(path);
    tail.push(basename(current));
    current = parent;
  }
  try {
    return join(realpathSync(current), ...tail.toReversed());
  } catch {
    return resolve(path);
  }
}

function realUserHome(): string {
  try {
    return userInfo().homedir;
  } catch {
    return homedir();
  }
}

export function isBlockedTestStateDir(
  dir: string,
  env: Env = process.env,
  userHome = realUserHome(),
): boolean {
  const inTest =
    (env["NODE_TEST_CONTEXT"] ?? "") !== "" || (process.env["NODE_TEST_CONTEXT"] ?? "") !== "";
  if (!inTest || !isAbsolute(userHome)) return false;
  const hostDefault = join(userHome, ".local", "state", "agent-orchestration", "queue-watch");
  return canonical(dir) === canonical(hostDefault);
}

export function assertIsolatedTestState(
  dir: string,
  env: Env = process.env,
  userHome?: string,
): void {
  if (isBlockedTestStateDir(dir, env, userHome)) {
    throw new Error(
      "refusing to access the host queue-watch state directory under NODE_TEST_CONTEXT; action: set HOME or XDG_STATE_HOME to a temporary directory in the test",
    );
  }
}
