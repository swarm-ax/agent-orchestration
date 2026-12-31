import process from "node:process";

const routes: Record<string, (args: string[]) => Promise<number>> = {
  discover: async (args) => (await import("./commands/ops/discover.ts")).runDiscoverCli(args),
  doctor: async (args) => (await import("./doctor-cli.ts")).runDoctor(args),
  gc: async (args) => (await import("./installer/entry.ts")).runGc(args),
  install: async (args) => (await import("./installer/entry.ts")).runInstall(args),
  mcp: async (args) =>
    args.length === 0
      ? (await import("./mcp/entry.ts")).runMcp()
      : (await import("./mcp/install-cli.ts")).runMcpCli(args),
  "queue-watch": async (args) =>
    (await import("./queue-watch/cli.ts")).runQueueWatch(args, process.env),
};

export function runRoute(command: string | undefined, args: string[]): Promise<number> | undefined {
  if (command === "worktrees" && args[0] === "ownership")
    return import("./commands/worktrees/ownership.ts").then(({ runOwnership }) =>
      runOwnership(args.slice(1)),
    );
  if (command === "worktrees")
    return import("./commands/worktrees/entry.ts").then(({ runWorktrees }) => runWorktrees(args));
  return command !== undefined && Object.hasOwn(routes, command)
    ? routes[command]?.(args)
    : undefined;
}
