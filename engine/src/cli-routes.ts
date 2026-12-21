const routes: Record<string, (args: string[]) => Promise<number>> = {
  doctor: async (args) => (await import("./doctor-cli.ts")).runDoctor(args),
  mcp: async () => (await import("./mcp/entry.ts")).runMcp(),
};

export function runRoute(command: string | undefined, args: string[]): Promise<number> | undefined {
  return command !== undefined && Object.hasOwn(routes, command)
    ? routes[command]?.(args)
    : undefined;
}
