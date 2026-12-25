import { readSync } from "node:fs";
import { dirname } from "node:path";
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
import * as disc from "../../host/discovery.ts";

const MAX_STDIN_BYTES = 1024 * 1024;
const STDIN_WAIT_MS = 5_000;
const SOURCES: ReadonlySet<string> = new Set("cli hook file declared manual".split(" "));
const USAGE =
  "usage: orch discover --from <path|-> [--harness ID] [--environment-id ID] [--source cli|hook|file|declared|manual] [--replace] [--assets PATH]\n";
export type DiscoverResult = { exitCode: number; stdout: string; stderr: string };
function readStdinBounded(): string | undefined {
  const chunks: Buffer[] = [];
  let total = 0;
  const buf = Buffer.alloc(65536);
  let pause: Int32Array | undefined;
  let deadline: number | undefined;
  try {
    for (;;) {
      let got: number;
      try {
        got = readSync(0, buf, 0, buf.length, null);
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "EAGAIN"))
          return undefined;
        deadline ??= performance.now() + STDIN_WAIT_MS;
        if (performance.now() >= deadline) return undefined;
        pause ??= new Int32Array(new SharedArrayBuffer(4));
        Atomics.wait(pause, 0, 0, 2);
        continue;
      }
      if (got === 0) break;
      deadline = undefined;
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
const VALUED_FLAGS = new Set("--from --harness --environment-id --source --assets".split(" "));
const SWITCH_FLAGS = new Set(["--replace", "-h", "--help"]);
const errArg = (m: string, a: string) => ({ ok: false as const, res: fail(m, a) });
function checkUnknownArgs(argv: readonly string[]): DiscoverResult | undefined {
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i] ?? "";
    const eq = t.indexOf("=");
    const name = eq < 0 ? t : t.slice(0, eq);
    if (SWITCH_FLAGS.has(name) && eq < 0) continue;
    if (VALUED_FLAGS.has(name)) {
      if (eq < 0) i++;
      continue;
    }
    return fail(
      `unknown argument ${t}`,
      `remove ${t} and rerun scripts/orch discover --from <file>`,
    );
  }
  return undefined;
}
function parseDiscoverArgs(argv: readonly string[], env: DiscoveryEnv) {
  if (hasHelpFlag(argv))
    return { ok: false as const, res: { exitCode: 0, stdout: USAGE, stderr: "" } };
  const bad = checkUnknownArgs(argv);
  if (bad !== undefined) return { ok: false as const, res: bad };
  const from = extractFlag(argv, "--from");
  if (from === undefined || from.trim() === "")
    return errArg(
      "discover requires --from <path|->",
      "rerun scripts/orch discover --from <file|-> with structured discovery JSON",
    );
  const rawSource = extractFlag(argv, "--source");
  const source = (rawSource ?? (from === "-" ? "manual" : "file")) as disc.DiscoverySource;
  if (!SOURCES.has(source))
    return errArg(
      `invalid --source ${rawSource ?? ""}`,
      "pass --source cli|hook|file|declared|manual and rerun discover",
    );
  const harness = disc.detectDiscoveryHarness(env, extractFlag(argv, "--harness"));
  if (harness === undefined && (env.AO_DISCOVERY_FILE ?? "").trim() === "")
    return errArg(
      "cannot detect harness for discovery cache",
      "pass --harness <id> (e.g. t3, codex, claude) and rerun scripts/orch discover --harness <id> --from <file>",
    );
  return { ok: true as const, from, source, harness: harness ?? "harness" };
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
  const parsed = disc.parseAvailableFileContent(args.from, text);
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
  const assetsArg = extractFlag(argv, "--assets");
  const hasAssets = hasFlag(argv, "--assets");
  const assets =
    hasAssets && (assetsArg === undefined || assetsArg.trim() === "")
      ? undefined
      : tryLoadAssetsMap(opts.env, opts.cwd, assetsArg);
  if (hasAssets && assets === undefined)
    return fail(
      `cannot read assets file ${assetsArg ?? ""}`.trimEnd(),
      "pass a readable YAML file to --assets and rerun discover",
    );
  let cachePath: string;
  let candidate: ReturnType<typeof disc.buildDiscoveryCache>;
  try {
    cachePath = disc.discoveryCachePath({
      harness: args.harness,
      environmentId: envId,
      env: opts.env,
      cwd: opts.cwd,
    });
    candidate = disc.buildDiscoveryCache({
      harness: args.harness,
      environmentId: envId,
      source: args.source,
      providers: parsed.providers,
      assets,
      now: opts.now,
    });
  } catch (err) {
    return fail(
      err instanceof Error ? err.message : String(err),
      "pass a valid --harness and --environment-id and rerun discover",
    );
  }
  const integrity = checkDiscoveryIntegrity({
    harness: args.harness,
    assets,
    existingCache: disc.readDiscoveryCache(cachePath),
    now: opts.now,
    candidate,
    forCacheWrite: true,
    replace: hasFlag(argv, "--replace"),
    canonicalProvider: canonicalProviderResolver(assets, args.harness),
  });
  if (!integrity.ok)
    return { exitCode: 1, stdout: formatIntegrityIssues(integrity.issues, "discover"), stderr: "" };
  try {
    disc.writeDiscoveryCache(cachePath, candidate);
  } catch (err) {
    return fail(
      `cannot write discovery cache ${cachePath}: ${err instanceof Error ? err.message : String(err)}`,
      `ensure ${dirname(cachePath)} is writable (or set XDG_STATE_HOME / AO_DISCOVERY_FILE) and rerun discover`,
    );
  }
  return {
    exitCode: 0,
    stdout: `ok: saved ${args.harness} discovery (${candidate.providers.length} providers, ${candidate.pairs.length} pairs) to ${cachePath}\n`,
    stderr: "",
  };
}
export function runDiscoverCli(argv: readonly string[]): number {
  const { exitCode, stdout, stderr } = runDiscover(argv, { env: process.env, cwd: process.cwd() });
  if (stdout !== "") process.stdout.write(stdout);
  if (stderr !== "") process.stderr.write(stderr);
  return exitCode;
}
