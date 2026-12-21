import { GUARD_EVENT } from "./lifecycle-install-command.ts";
import { applyHookInstall, defaultHookEvents, planHookInstall } from "./lifecycle-install.ts";
import type { HookInstallOptions } from "./lifecycle-install.ts";
import { exitStatus, superviseCommand } from "./lifecycle-supervisor.ts";
import type { SuperviseOptions } from "./lifecycle-supervisor.ts";

// Lifecycle subcommands that lifecycle-hook-cli.ts loads lazily, off the hook path.

const FORWARDED_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

function flagValue(argv: readonly string[], flag: string, end = argv.length): string | undefined {
  const index = argv.indexOf(flag);
  return index === -1 || index + 1 >= end ? undefined : argv[index + 1];
}

const INSTALL_USAGE =
  "usage: install --harness claude|codex [--root DIR] [--config PATH] [--route legacy|native] [--guard] [--apply]\n";

// `install`: without --apply it is a dry run that prints the exact diff and writes nothing.
// `--route` (else AO_HOOK_ROUTE, default legacy) picks the hook command; `--guard` also manages
// the PreToolUse command guard. Exit 1 on conflict, 2 on usage.
export function runInstallCli(argv: readonly string[], env: NodeJS.ProcessEnv): number {
  const harness = flagValue(argv, "--harness");
  const route = flagValue(argv, "--route");
  const badRoute = argv.includes("--route") && route !== "legacy" && route !== "native";
  if ((harness !== "claude" && harness !== "codex") || badRoute) {
    process.stderr.write(INSTALL_USAGE);
    return 2;
  }
  const options: HookInstallOptions = { harness, env };
  if (route === "legacy" || route === "native") options.route = route;
  if (argv.includes("--guard")) options.events = [...defaultHookEvents(harness), GUARD_EVENT];
  const root = flagValue(argv, "--root");
  const configPath = flagValue(argv, "--config");
  if (root !== undefined) options.root = root;
  if (configPath !== undefined) options.configPath = configPath;
  const plan = argv.includes("--apply") ? applyHookInstall(options) : planHookInstall(options);
  process.stdout.write(plan.diff);
  const reason = plan.reason === null ? "" : ` (${plan.reason})`;
  process.stderr.write(`${plan.status}: ${plan.path}${reason}\n`);
  return plan.status === "conflict" ? 1 : 0;
}

// `supervise [--grace-ms N] -- <command> [args...]`: runs the command in its own process group,
// forwards SIGINT/SIGTERM/SIGHUP to the group, and exits with the child's status.
export async function runSupervisorCli(argv: readonly string[]): Promise<number> {
  const separator = argv.indexOf("--");
  const command = separator === -1 ? undefined : argv[separator + 1];
  const grace = flagValue(argv, "--grace-ms", separator);
  const graceFlag = argv.slice(0, Math.max(separator, 0)).includes("--grace-ms");
  if (command === undefined || (graceFlag && !(Number(grace) >= 0))) {
    process.stderr.write("usage: supervise [--grace-ms N] -- <command> [args...]\n");
    return 2;
  }
  const options: SuperviseOptions = {};
  if (grace !== undefined) options.graceMs = Number(grace);
  // Handlers go in before spawn: `process.on` installs the OS handler synchronously and Node runs
  // it later from the event loop, so a signal sent once the child exists is always forwarded
  // instead of killing this process with the default action and orphaning the group. Node passes
  // the signal name to its listener; one shared listener keeps this compilable by scriptc.
  let supervised: ReturnType<typeof superviseCommand> | undefined;
  const forward = (signal: NodeJS.Signals) => supervised?.cancel(signal);
  for (const signal of FORWARDED_SIGNALS) process.on(signal, forward);
  try {
    supervised = superviseCommand(command, argv.slice(separator + 2), options);
    const result = await supervised.done;
    if (result.error !== null) process.stderr.write(`supervise: ${result.error}\n`);
    return exitStatus(result);
  } finally {
    for (const signal of FORWARDED_SIGNALS) process.off(signal, forward);
  }
}
