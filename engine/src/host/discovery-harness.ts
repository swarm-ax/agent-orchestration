import { pyStrip } from "../commands-plans/types.ts";

type Env = Readonly<Record<string, string | undefined>>;

export const trimOpt = (v: string | undefined): string | undefined => pyStrip(v ?? "") || undefined;

function detectSessionHarness(env: Env): string | undefined {
  if (trimOpt(env.CODEX_THREAD_ID) !== undefined) return "codex";
  if (trimOpt(env.CLAUDECODE) !== undefined) return "claude";
  const keys = Object.keys(env).filter((k) => trimOpt(env[k]) !== undefined);
  return keys.some((k) => k.startsWith("ANTIGRAVITY_"))
    ? "antigravity"
    : keys.some((k) => k.startsWith("GEMINI_CLI"))
      ? "gemini"
      : undefined;
}

const dispatchHosts = [
  {
    harness: "t3",
    identifiesThread: (env: Env) => trimOpt(env.T3CODE_THREAD_ID) !== undefined,
    // ACP supplies both parts of the session's MCP connection. Service launch metadata
    // can be inherited outside a hosted session.
    hostsSession: (env: Env) =>
      trimOpt(env.T3_ACP_MCP_ENDPOINT) !== undefined &&
      (trimOpt(env.T3_ACP_MCP_NODE) ?? trimOpt(env.T3_ACP_MCP_CALL)) !== undefined,
  },
];

/** Resolve the dispatch harness and the local harness whose capture may conflict with it. */
export function discoveryHarnessContext(
  env: Env,
  explicit?: string,
): {
  harness: string | undefined;
  hosted: boolean;
  freshOnly?: boolean;
  local?: string | undefined;
} {
  const direct = trimOpt(explicit) ?? trimOpt(env.AGENT_ORCHESTRATION_HARNESS);
  if (direct !== undefined) return { harness: direct, hosted: false };
  const local = detectSessionHarness(env);
  for (const host of dispatchHosts) {
    if (host.identifiesThread(env)) return { harness: host.harness, hosted: true, local };
    if (host.hostsSession(env))
      return { harness: host.harness, hosted: true, freshOnly: true, local };
  }
  return { harness: local, hosted: false };
}

/** Explicit argument, environment override, dispatch host, then standalone harness. */
export function detectDiscoveryHarness(env: Env, explicit?: string): string | undefined {
  return discoveryHarnessContext(env, explicit).harness;
}
