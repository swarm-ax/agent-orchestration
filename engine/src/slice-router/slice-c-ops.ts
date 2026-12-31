import { realpathSync } from "node:fs";

import { probeCodex } from "../commands/assets/entry-probe-live.ts";
import { runFollowups, runProbeCommand } from "../commands/assets/entry.ts";
import { runStatusCommand, statusLockTimeoutMs } from "../commands/assets/status.ts";
import { landCheckCmd } from "../commands/landing/entry-p9b.ts";
import { orchCommandWords } from "../commands/shared/orch-command.ts";
import { ASSETS_ENV } from "../core/entry.ts";
import { defer, type Handler } from "./slice-c-base.ts";

export { ops, runProdCheck } from "./slice-ops.ts";

export const landCheck: Handler = (argv, { cwd, env, home, assetsPath }, ctx) => {
  const vars = ctx.assetsPath === undefined ? env : { ...env, [ASSETS_ENV]: assetsPath };
  const landingLock = { meter: ctx.route.lockMeter, timedOut: false };
  ctx.route.landingLock = landingLock;
  return landCheckCmd(
    ["land-check", ...argv],
    {
      cwd,
      ...(ctx.home === undefined ? {} : { home }),
      env: ctx.home === undefined ? vars : { ...vars, HOME: home },
    },
    landingLock,
  );
};

export const status: Handler = (argv, { cwd, env, home, assetsPath }, ctx) => {
  const timeout = statusLockTimeoutMs(env.AO_ASSETS_LOCK_WAIT_SECONDS);
  return runStatusCommand(argv, {
    ...(timeout !== undefined ? { wait: { timeout, min: 1000, max: 10000 } } : {}),
    home,
    ops: { realpathCwd: () => realpathSync.native(cwd) },
    env: ctx.assetsPath === undefined ? env : { ...env, [ASSETS_ENV]: assetsPath },
  });
};

export { runExhaust } from "../commands/assets/entry-k5.ts";
export { runFailureCommand } from "../commands/assets/entry-failure-cmd.ts";

const followupPaths = new Set(["--assets", "--ledger", "--plans-dir", "--catalog"]);

export const followups: Handler = (argv, { cwd, home, env, assetsPath }) => {
  // The writer resolves path arguments against the process working directory.
  if (
    cwd !== process.cwd() &&
    (!assetsPath.startsWith("/") ||
      argv.some((word) => followupPaths.has(word.split("=")[0] ?? "")))
  )
    return defer("followups path needs caller cwd");
  return runFollowups(["followups", ...argv], {
    cwd,
    home,
    env: { ...env, [ASSETS_ENV]: assetsPath },
  });
};

export const probe: Handler = (argv, { cwd, home, env, assetsPath }, ctx) => {
  const vars = ctx.assetsPath === undefined ? env : { ...env, [ASSETS_ENV]: assetsPath };
  const bridge = ctx.route.probeBridge;
  return runProbeCommand(argv, {
    ...(bridge?.snapshot === undefined ? {} : { bridgedAvailability: bridge.snapshot }),
    ...(bridge === undefined ? {} : { rerunArgv: orchCommandWords(undefined, bridge.original) }),
    cwd,
    home,
    env: vars,
    // Only local rollout logs. Missing built-in samplers defer before the transaction.
    samplers: {
      codex: (cfg, now, context) => probeCodex(cfg, now, context, { ...vars, HOME: home }),
    },
  });
};
