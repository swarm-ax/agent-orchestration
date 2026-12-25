import { readSync } from "node:fs";
import process from "node:process";

import {
  canonicalProviderResolver,
  extractFlag,
  formatIntegrityIssues,
  hasFlag,
  hasHelpFlag,
  readBoundedUtf8File,
  tryLoadAssetsMap,
  type DiscoveryEnv,
} from "../../host/discovery-guard.ts";
import { checkDiscoveryIntegrity } from "../../host/discovery-integrity.ts";
import {
  buildDiscoveryCache,
  detectDiscoveryHarness,
  discoveryCachePath,
  parseAvailableFileContent,
  readDiscoveryCache,
  writeDiscoveryCache,
  type DiscoverySource,
} from "../../host/discovery.ts";

const MAX_STDIN_BYTES = 1024 * 1024;
const SOURCES: ReadonlySet<string> = new Set(["cli", "hook", "file", "declared", "manual"]);
const USAGE =
  "usage: orch discover --from <path|-> [--harness ID] [--environment-id ID] [--source cli|hook|file|declared|manual] [--replace] [--assets PATH]\n";

export type DiscoverResult = { exitCode: number; stdout: string; stderr: string };

function readStdinBounded(): string | undefined {
  const chunks: Buffer[] = [];
  let total = 0;
  const buf = Buffer.alloc(65536);
  try {
    for (;;) {
      const got = readSync(0, buf, 0, buf.length, null);
      if (got === 0) break;
      total += got;
      if (total > MAX_STDIN_BYTES) return undefined;
      chunks.push(Buffer.from(buf.subarray(0, got)));
    }
    return Buffer.concat(chunks).toString("utf8");
  } catch {
    return undefined;
  }
}

const fail = (message: string, actionLine: string): DiscoverResult => ({
  exitCode: 1,
  stdout: `error: ${message}\naction: ${actionLine}\n`,
  stderr: "",
});

function parseDiscoverArgs(
  argv: readonly string[],
  env: DiscoveryEnv,
):
  | { ok: true; from: string; source: DiscoverySource; harness: string }
  | { ok: false; res: DiscoverResult } {
  if (hasHelpFlag(argv)) return { ok: false, res: { exitCode: 0, stdout: USAGE, stderr: "" } };
  const from = extractFlag(argv, "--from");
  if (from === undefined || from.trim() === "")
    return {
      ok: false,
      res: fail(
        "discover requires --from <path|->",
        "rerun scripts/orch discover --from <file|-> with structured discovery JSON",
      ),
    };
  const rawSource = extractFlag(argv, "--source");
  const source = (rawSource ?? (from === "-" ? "manual" : "file")) as DiscoverySource;
  if (!SOURCES.has(source))
    return {
      ok: false,
      res: fail(
        `invalid --source ${rawSource ?? ""}`,
        "pass --source cli|hook|file|declared|manual and rerun discover",
      ),
    };
  const harness = detectDiscoveryHarness(env, extractFlag(argv, "--harness"));
  if (harness === undefined && (env.AO_DISCOVERY_FILE ?? "").trim() === "")
    return {
      ok: false,
      res: fail(
        "cannot detect harness for discovery cache",
        "pass --harness <id> (e.g. t3, codex, claude) and rerun scripts/orch discover --harness <id> --from <file>",
      ),
    };
  return { ok: true, from, source, harness: harness ?? "harness" };
}

export function runDiscover(
  argv: readonly string[],
  opts: { env: DiscoveryEnv; cwd: string; stdin?: string | undefined; now?: Date | undefined },
): DiscoverResult {
  const args = parseDiscoverArgs(argv, opts.env);
  if (!args.ok) return args.res;
  const text =
    args.from === "-"
      ? (opts.stdin ?? readStdinBounded())
      : readBoundedUtf8File(args.from, opts.cwd);
  if (text === undefined)
    return fail(
      `cannot read discovery input ${args.from}`,
      "pass a readable UTF-8 JSON file (<= 1 MiB) to scripts/orch discover --from <file>",
    );
  const parsed = parseAvailableFileContent(args.from, text);
  if (!parsed.ok)
    return fail(
      `invalid discovery payload: ${parsed.reason}`,
      "save structured discovery JSON (with providers[]) and rerun scripts/orch discover --from <file>",
    );
  if (!parsed.capabilities || parsed.providers === undefined)
    return fail(
      "plain pair lists without providers[] cannot update the shared discovery cache",
      "pass structured discovery JSON (with providers[]) to scripts/orch discover --from <file>",
    );
  const envId = extractFlag(argv, "--environment-id") ?? opts.env.T3_ENVIRONMENT_ID;
  const assets = tryLoadAssetsMap(opts.env, opts.cwd, extractFlag(argv, "--assets"));
  let cachePath: string;
  try {
    cachePath = discoveryCachePath({
      harness: args.harness,
      environmentId: envId,
      env: opts.env,
      cwd: opts.cwd,
    });
  } catch (err) {
    return fail(
      err instanceof Error ? err.message : String(err),
      "pass a valid --harness and --environment-id and rerun discover",
    );
  }
  const candidate = buildDiscoveryCache({
    harness: args.harness,
    environmentId: envId,
    source: args.source,
    providers: parsed.providers,
    assets,
    now: opts.now,
  });
  const integrity = checkDiscoveryIntegrity({
    harness: args.harness,
    assets,
    existingCache: readDiscoveryCache(cachePath),
    now: opts.now,
    candidate,
    forCacheWrite: true,
    replace: hasFlag(argv, "--replace"),
    canonicalProvider: canonicalProviderResolver(assets, args.harness),
  });
  if (!integrity.ok)
    return { exitCode: 1, stdout: formatIntegrityIssues(integrity.issues), stderr: "" };
  writeDiscoveryCache(cachePath, candidate);
  return {
    exitCode: 0,
    stdout: `ok: saved ${args.harness} discovery (${candidate.providers.length} providers, ${candidate.pairs.length} pairs) to ${cachePath}\n`,
    stderr: "",
  };
}

export function runDiscoverCli(argv: readonly string[]): number {
  const result = runDiscover(argv, { env: process.env, cwd: process.cwd() });
  if (result.stdout !== "") process.stdout.write(result.stdout);
  if (result.stderr !== "") process.stderr.write(result.stderr);
  return result.exitCode;
}
