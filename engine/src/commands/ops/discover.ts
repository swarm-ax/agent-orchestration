import { readSync } from "node:fs";
import { dirname } from "node:path";
import process from "node:process";

import type { YamlMap } from "../../core/yaml.ts";
import {
  captureDiscovery,
  hookResponse,
  MAX_DISCOVERY_BYTES,
} from "../../host/discovery-capture.ts";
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
import { profileFor, recordHookRejection, type HookRejection } from "../../host/discovery-live.ts";
import * as disc from "../../host/discovery.ts";
import { pythonRegex } from "../../parity/regex.ts";

const STDIN_WAIT_MS = 5_000;
const SOURCES: ReadonlySet<string> = new Set("cli hook file declared manual".split(" "));
const USAGE =
  "usage: orch discover (--from <path|-> | --capture) [--harness ID] [--environment-id ID] [--source cli|hook|file|declared|manual] [--replace] [--assets PATH]\n";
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
      if (total > MAX_DISCOVERY_BYTES) return undefined;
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
const SWITCH_FLAGS = new Set(["--capture", "--replace", "-h", "--help"]);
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
  const capture = hasFlag(argv, "--capture");
  if (capture && (from !== undefined || hasFlag(argv, "--source")))
    return errArg(
      "--capture supplies its own discovery input and source",
      "rerun scripts/orch discover --capture without --from or --source",
    );
  if (!capture && (from === undefined || from.trim() === ""))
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
  return { ok: true as const, from, capture, source, harness: harness ?? "harness" };
}

type DiscoverOptions = {
  env: DiscoveryEnv;
  cwd: string;
  stdin?: string | undefined;
  now?: Date | undefined;
  loadedAssets?: YamlMap;
};

function readDiscoveryInput(
  args: Extract<ReturnType<typeof parseDiscoverArgs>, { ok: true }>,
  opts: DiscoverOptions,
  assets: YamlMap | undefined,
  assetsArg: string | undefined,
): { source: disc.DiscoverySource; providers: disc.DiscoveryProvider[] } | DiscoverResult {
  const captured = args.capture
    ? captureDiscovery({ ...opts, harness: args.harness, assets, assetsArg })
    : undefined;
  if (args.capture && captured === undefined)
    return fail(
      "no automatic discovery returned models",
      "pass a harness-generated file to scripts/orch discover --from <file>",
    );
  const inputLabel = args.from ?? "automatic discovery";
  const input =
    captured?.text ??
    (args.from === "-"
      ? (opts.stdin ?? readStdinBounded())
      : readBoundedUtf8File(inputLabel, opts.cwd));
  const source = captured?.source ?? args.source;
  let text = input;
  if (input !== undefined && source === "hook") {
    try {
      text = hookResponse(input);
    } catch {
      text = undefined;
    }
  }
  if (text === undefined)
    return fail(
      `cannot read discovery input ${inputLabel}`,
      "pass a readable UTF-8 JSON file (<= 1 MiB) to scripts/orch discover --from <file>",
    );
  const parsed = disc.parseAvailableFileContent(inputLabel, text);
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
  return { source, providers: parsed.providers };
}

export type PreparedDiscovery = {
  reused?: boolean;
  cachePath: string;
  candidate: disc.DiscoveryCache;
};

/** One select invocation can hand its capture attempt to the Python bridge. */
export type SelectCapture = { attempt?: { prepared: PreparedDiscovery | undefined } };

export function prepareDiscovery(
  argv: readonly string[],
  opts: DiscoverOptions,
  onReject?: (reason: HookRejection) => void,
): PreparedDiscovery | DiscoverResult {
  const args = parseDiscoverArgs(argv, opts.env);
  if (!args.ok) return args.res;
  const envId = extractFlag(argv, "--environment-id") ?? opts.env.T3_ENVIRONMENT_ID;
  const assetsArg = extractFlag(argv, "--assets");
  const hasAssets = hasFlag(argv, "--assets");
  const assets =
    hasAssets && (assetsArg === undefined || assetsArg.trim() === "")
      ? undefined
      : (opts.loadedAssets ?? tryLoadAssetsMap(opts.env, opts.cwd, assetsArg));
  if (hasAssets && assets === undefined) {
    onReject?.("assets");
    return fail(
      `cannot read assets file ${assetsArg ?? ""}`.trimEnd(),
      "pass a readable YAML file to --assets and rerun discover",
    );
  }
  const input = readDiscoveryInput(args, opts, assets, assetsArg);
  if ("exitCode" in input) return input;
  const { source, providers } = input;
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
      source,
      providers,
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
    localCodex:
      args.capture &&
      args.harness === "codex" &&
      source === "cli" &&
      profileFor(assets, "codex")?.has("discovery_command") !== true,
    replace: hasFlag(argv, "--replace"),
    canonicalProvider: canonicalProviderResolver(assets, args.harness),
  });
  if (!integrity.ok) {
    onReject?.("integrity");
    return { exitCode: 1, stdout: formatIntegrityIssues(integrity.issues, "discover"), stderr: "" };
  }
  return { cachePath, candidate };
}

function receiveHook(opts: DiscoverOptions, scope: readonly string[]): DiscoverResult {
  const silent = { exitCode: 0, stdout: "", stderr: "" };
  try {
    const event = JSON.parse(opts.stdin ?? readStdinBounded() ?? "") as {
      hook_event_name?: unknown;
      tool_name?: unknown;
      tool_input?: { search?: unknown; environmentId?: unknown };
      tool_response?: unknown;
    };
    if (
      event.hook_event_name !== "PostToolUse" ||
      typeof event.tool_name !== "string" ||
      !pythonRegex(String.raw`^(?:mcp__.+__|mcp_[^_].*_)?orchestrator_capabilities$`).test(
        event.tool_name,
      )
    )
      return silent;
    const search = event.tool_input?.search;
    if (search !== undefined && (typeof search !== "string" || search.trim())) return silent;
    saveHookCapture(opts, scope, event.tool_input?.environmentId, event.tool_response);
  } catch {
    /* A hook must never interfere with the tool response. */
  }
  return silent;
}

function saveHookCapture(
  opts: DiscoverOptions,
  scope: readonly string[],
  id: unknown,
  response: unknown,
): void {
  const harness = disc.detectDiscoveryHarness(opts.env) ?? "t3";
  const invalidId =
    id !== undefined &&
    (typeof id !== "string" ||
      id.includes("..") ||
      !pythonRegex(String.raw`^[a-z0-9][a-z0-9_.-]*$`, "i").test(id));
  const environmentId = typeof id === "string" && !invalidId ? id : opts.env.T3_ENVIRONMENT_ID;
  const cachePath = disc.discoveryCachePath({ ...opts, harness, environmentId });
  if (invalidId) {
    recordHookRejection(cachePath, "environment");
    return;
  }
  let reason: HookRejection = "payload";
  const prepared =
    response === undefined
      ? undefined
      : prepareDiscovery(
          [
            "--from",
            "-",
            "--source",
            "hook",
            "--harness",
            harness,
            ...scope,
            ...(environmentId === undefined ? [] : ["--environment-id", environmentId]),
          ],
          { ...opts, stdin: JSON.stringify(response) },
          (rejection) => {
            reason = rejection;
          },
        );
  if (prepared === undefined || "exitCode" in prepared || !prepared.candidate.providers.length) {
    recordHookRejection(cachePath, reason);
    return;
  }
  try {
    disc.writeDiscoveryCache(prepared.cachePath, prepared.candidate);
  } catch {
    recordHookRejection(cachePath, "write");
    return;
  }
}
export function runDiscover(argv: readonly string[], opts: DiscoverOptions): DiscoverResult {
  if (argv[0] === "--hook") {
    const assets = extractFlag(argv, "--assets");
    return receiveHook(opts, assets === undefined ? [] : ["--assets", assets]);
  }
  const prepared = prepareDiscovery(argv, opts);
  if ("exitCode" in prepared) return prepared;
  return saveDiscovery(prepared);
}

export function saveDiscovery(prepared: PreparedDiscovery): DiscoverResult {
  const { cachePath, candidate } = prepared;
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
    stdout: `ok: saved ${candidate.harness} discovery (${candidate.providers.length} providers, ${candidate.pairs.length} pairs) to ${cachePath}\n`,
    stderr: "",
  };
}
export function runDiscoverCli(argv: readonly string[]): number {
  const { exitCode, stdout, stderr } = runDiscover(argv, { env: process.env, cwd: process.cwd() });
  if (stdout !== "") process.stdout.write(stdout);
  if (stderr !== "") process.stderr.write(stderr);
  return exitCode;
}
