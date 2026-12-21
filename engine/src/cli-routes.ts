const routes: Record<string, (args: string[]) => Promise<number>> = {
  doctor: async (args) => (await import("./doctor-cli.ts")).runDoctor(args),
  mcp: async (args) =>
    args.length === 0
      ? (await import("./mcp/entry.ts")).runMcp()
      : (await import("./mcp/install-cli.ts")).runMcpCli(args),
};

export function runRoute(command: string | undefined, args: string[]): Promise<number> | undefined {
  return command !== undefined && Object.hasOwn(routes, command)
    ? routes[command]?.(args)
    : undefined;
}
