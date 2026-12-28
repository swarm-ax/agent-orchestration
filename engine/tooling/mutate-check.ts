import { spawn, spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import { signalGroup } from "../src/lifecycle-supervisor.ts";
import { lowerPriorityLocally, withVerifySlot } from "./local-priority.ts";
import { withScratchDir } from "./scratch-dir.ts";

const DEFAULT_TIMEOUT_S = 180;
const ESTIMATED_SCRATCH_BYTES = 5 * 1024 * 1024;
const TERMINATION_GRACE_MS = 1_000;
const useProcessGroups = process.platform !== "win32";

type MutateVerdict = "killed" | "survived" | "timeout" | "error";
type MutateSpec = { dest: string; src: string };
type MutateCheckOptions = {
  repoRoot: string;
  mutations: readonly MutateSpec[];
  fast: readonly string[];
  slow: readonly string[];
  pattern?: string | undefined;
  timeoutMs: number;
  cwd?: string | undefined;
  slotHost?: Parameters<typeof withVerifySlot>[2];
};
export type MutateResult = {
  verdict: MutateVerdict;
  phase?: "fast" | "slow" | undefined;
  file?: string | undefined;
  test?: string | undefined;
  reason?: string | undefined;
  waitedMs: number;
  elapsedMs: number;
  fastRan: number;
  slowRan: number;
  exitCode: number;
};

type FailEvent = {
  kind: "fail";
  name: string;
  file?: string;
  failureType?: string;
  errorName?: string;
  errorCode?: string;
  errorCodes?: string[];
  message?: string;
};
type SummaryEvent = { kind: "summary"; tests: number; skipped: number; todo: number };
type ReporterEvent = SummaryEvent | FailEvent;
type FileOutcome = { verdict: MutateVerdict; ran: number; test?: string; reason?: string };

const REPORTER_SOURCE = `export default async function* mutateReporter(source) {
  for await (const { type, data } of source) {
    if (type === "test:summary" && data?.file !== undefined && data?.counts) {
      yield JSON.stringify({
        kind: "summary",
        tests: data.counts.tests ?? 0,
        skipped: data.counts.skipped ?? 0,
        todo: data.counts.todo ?? 0,
      }) + "\\n";
    } else if (type === "test:fail" && data) {
      if (Boolean(data.todo)) continue;
      const err = data.details?.error, cause = err?.cause;
      if (err?.failureType === "subtestsFailed") continue;
      const errorCodes = [];
      for (let cur = err; cur && typeof cur === "object" && errorCodes.length < 8; cur = cur.cause) {
        if (typeof cur.code === "string") errorCodes.push(cur.code);
      }
      yield JSON.stringify({
        kind: "fail",
        name: String(data.name ?? ""),
        file: typeof data.file === "string" ? data.file : undefined,
        failureType: typeof err?.failureType === "string" ? err.failureType : undefined,
        errorName: typeof (cause?.name ?? err?.name) === "string" ? (cause?.name ?? err?.name) : undefined,
        errorCode: typeof (cause?.code ?? err?.code) === "string" ? (cause?.code ?? err?.code) : undefined,
        errorCodes,
        message: String(cause?.message ?? err?.message ?? "").slice(0, 400),
      }) + "\\n";
    }
  }
}\n`;

const SUPPORTED_EXTS = new Set([".ts", ".mts", ".cts", ".tsx", ".js", ".mjs", ".cjs", ".jsx"]);
const INFRA_CODES = new Set([
  "EROFS",
  "ERR_MODULE_NOT_FOUND",
  "ERR_UNKNOWN_FILE_EXTENSION",
  "ERR_INVALID_ARG_VALUE",
  "MODULE_NOT_FOUND",
  "ENOENT",
]);
const INFRA_STDERR_RE =
  /\b(?:SyntaxError|ERR_MODULE_NOT_FOUND|ERR_UNKNOWN_FILE_EXTENSION|Cannot find module|Cannot find package|EROFS)\b/u;

const usageError = (message: string, action: string): Error =>
  Object.assign(new Error(`error: ${message}\naction: ${action}`), { exitCode: 2 });

const isWithin = (root: string, target: string): boolean => {
  const rel = relative(root, target);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
};

function requireRegularFile(path: string, label: string, hint: string): void {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat === undefined) throw usageError(`${label} does not exist: ${path}`, hint);
  if (stat.isSymbolicLink() || !stat.isFile())
    throw usageError(`${label} must be a regular file (not a symlink or directory): ${path}`, hint);
}

function validateMutation(realRoot: string, cwd: string, spec: MutateSpec): MutateSpec {
  const parts = spec.dest.split(/[\\/]+/u).filter((p) => p !== "" && p !== ".");
  if (spec.dest === "" || isAbsolute(spec.dest) || parts.length === 0 || parts.includes(".."))
    throw usageError(
      `mutated target escapes the repo root: ${spec.dest}`,
      "pass --mutate <relative-dest=src> with a path inside the repo root",
    );
  const relDest = parts.join("/");
  const ext = extname(relDest).toLowerCase();
  if (!SUPPORTED_EXTS.has(ext))
    throw usageError(
      `unsupported mutation file extension (${ext === "" ? "none" : ext}): ${relDest}`,
      "mutate-check supports JS/TS modules only; Python/other mutations require a full-copy harness",
    );
  const destPath = resolve(realRoot, relDest);
  if (!isWithin(realRoot, destPath))
    throw usageError(
      `mutated target escapes the repo root: ${spec.dest}`,
      "pass --mutate <relative-dest=src> inside the repo root",
    );
  const hint = "point --mutate <dest=src> at a regular file without symlinked parent directories";
  for (let i = 0; i < parts.length - 1; i++) {
    const segPath = resolve(realRoot, parts.slice(0, i + 1).join("/"));
    const segStat = lstatSync(segPath, { throwIfNoEntry: false });
    if (segStat === undefined)
      throw usageError(`mutated target directory does not exist: ${relDest}`, hint);
    if (segStat.isSymbolicLink() || !segStat.isDirectory())
      throw usageError(
        `mutated target contains a symlinked directory: ${parts.slice(0, i + 1).join("/")}`,
        hint,
      );
  }
  requireRegularFile(destPath, "mutated target", hint);
  if (realpathSync(destPath) !== destPath)
    throw usageError(`mutated target escapes canonical path via symlink: ${relDest}`, hint);
  const srcPath = resolve(cwd, spec.src);
  requireRegularFile(srcPath, "mutated source", "pass a regular file as source in --mutate");
  return { dest: relDest, src: realpathSync(srcPath) };
}

function buildOverlay(
  realRoot: string,
  overlayRoot: string,
  mutations: readonly MutateSpec[],
): void {
  const mutatedDirs = new Set<string>([""]);
  const mutatedFiles = new Map<string, string>();
  for (const { dest, src } of mutations) {
    mutatedFiles.set(dest, src);
    for (let cur = dirname(dest); cur !== "." && cur !== ""; cur = dirname(cur))
      mutatedDirs.add(cur.replaceAll("\\", "/"));
  }
  for (const relDir of [...mutatedDirs].sort((a, b) => a.length - b.length)) {
    const srcDir = relDir === "" ? realRoot : join(realRoot, relDir);
    const dstDir = relDir === "" ? overlayRoot : join(overlayRoot, relDir);
    mkdirSync(dstDir, { recursive: true });
    for (const entry of readdirSync(srcDir)) {
      const relChild = relDir === "" ? entry : `${relDir}/${entry}`;
      if (mutatedDirs.has(relChild)) continue;
      const dstChild = join(dstDir, entry);
      const mutatedSrc = mutatedFiles.get(relChild);
      if (mutatedSrc !== undefined) copyFileSync(mutatedSrc, dstChild);
      else symlinkSync(join(srcDir, entry), dstChild);
    }
  }
}

function childEnvWithHook(
  hookPath: string,
  realRoot: string,
  overlayRoot: string,
  mutations: readonly MutateSpec[],
): NodeJS.ProcessEnv {
  const redirects = Object.fromEntries(
    mutations.map(({ dest }) => [
      pathToFileURL(join(realRoot, dest)).href,
      pathToFileURL(join(overlayRoot, dest)).href,
    ]),
  );
  writeFileSync(
    hookPath,
    `import { registerHooks } from "node:module";
const redirects = ${JSON.stringify(redirects)};
registerHooks({
  resolve(s, c, next) {
    const r = next(s, c);
    const q = r.url.indexOf("?"), h = r.url.indexOf("#");
    const i = q >= 0 && h >= 0 ? Math.min(q, h) : Math.max(q, h);
    const base = i >= 0 ? r.url.slice(0, i) : r.url;
    const suffix = i >= 0 ? r.url.slice(i) : "";
    const t = redirects[base];
    return t ? { ...r, url: t + suffix, shortCircuit: true } : r;
  },
});\n`,
    "utf8",
  );
  const hookUrl = pathToFileURL(hookPath).href;
  const env: NodeJS.ProcessEnv = { ...process.env };
  Reflect.deleteProperty(env, "NODE_TEST_CONTEXT");
  const prev = env["NODE_OPTIONS"] ?? "";
  env["NODE_OPTIONS"] = prev === "" ? `--import=${hookUrl}` : `${prev} --import=${hookUrl}`;
  return env;
}

function resolveTestFile(
  overlayRoot: string,
  testPath: string,
): { file: string; cwd: string } | null {
  if (testPath === "" || isAbsolute(testPath) || testPath.split(/[\\/]+/u).includes(".."))
    return null;
  const engineDir = join(overlayRoot, "engine");
  const hasEngine = existsSync(join(engineDir, "package.json"));
  const direct = resolve(overlayRoot, testPath);
  if (isWithin(overlayRoot, direct) && existsSync(direct))
    return {
      file: direct,
      cwd: isWithin(engineDir, direct) && hasEngine ? engineDir : overlayRoot,
    };
  const underEngine = resolve(engineDir, testPath);
  if (isWithin(overlayRoot, underEngine) && existsSync(underEngine))
    return { file: underEngine, cwd: engineDir };
  return null;
}

const isInfraFailure = (event: FailEvent, stderr: string): boolean =>
  event.failureType === "hookFailed" ||
  event.failureType === "cancelledByParent" ||
  event.errorName === "SyntaxError" ||
  (event.errorCode !== undefined && INFRA_CODES.has(event.errorCode)) ||
  (event.errorCodes?.some((code) => INFRA_CODES.has(code)) ?? false) ||
  (event.message !== undefined && /\bEROFS\b/u.test(event.message)) ||
  (event.file !== undefined && event.name === event.file) ||
  INFRA_STDERR_RE.test(stderr);

function requireBwrap(): void {
  if (process.platform !== "linux")
    throw usageError(
      "bwrap is required to keep the original workspace read-only",
      "run mutate-check on Linux with bubblewrap (bwrap) installed",
    );
  const probe = spawnSync(
    "bwrap",
    ["--bind", "/", "/", "--dev-bind", "/dev", "/dev", "--", "/bin/true"],
    {
      stdio: "ignore",
    },
  );
  if (probe.status !== 0)
    throw usageError(
      "bwrap is unavailable or failed to launch; refusing to run against a writable workspace",
      "install bubblewrap (bwrap) and ensure it is on PATH, then retry",
    );
}

function wrapCommand(
  realRoot: string,
  scratch: string,
  nodeArgs: readonly string[],
): { cmd: string; args: string[] } {
  return {
    cmd: "bwrap",
    args: [
      "--bind",
      "/",
      "/",
      "--dev-bind",
      "/dev",
      "/dev",
      "--unshare-pid",
      "--proc",
      "/proc",
      "--ro-bind",
      realRoot,
      realRoot,
      "--bind",
      scratch,
      scratch,
      "--die-with-parent",
      "--",
      process.execPath,
      ...nodeArgs,
    ],
  };
}

async function terminateGroup(pid: number | undefined): Promise<void> {
  if (pid === undefined) return;
  const alive = () => {
    if (useProcessGroups) return signalGroup(pid, 0);
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const send = (sig: NodeJS.Signals) => {
    if (useProcessGroups) signalGroup(pid, sig);
    else {
      try {
        process.kill(pid, sig);
      } catch {
        // Child already exited.
      }
    }
  };
  send("SIGTERM");
  const deadline = performance.now() + TERMINATION_GRACE_MS;
  while (alive() && performance.now() < deadline) await delay(25);
  if (alive()) {
    send("SIGKILL");
    const killDeadline = performance.now() + 500;
    while (alive() && performance.now() < killDeadline) await delay(20);
  }
}

function interpretOutcome(
  state: {
    timedOut: boolean;
    abortedOnFail: boolean;
    firstFail?: FailEvent;
    summary?: SummaryEvent;
  },
  stderr: string,
  code: number | null,
  remainingMs: number,
): FileOutcome {
  const tests = state.summary?.tests ?? 0;
  if (state.timedOut)
    return {
      verdict: "timeout",
      ran: tests,
      reason: `timed out after ${Math.round(remainingMs)}ms`,
    };
  if (state.firstFail !== undefined) {
    const fail = state.firstFail;
    const msg = fail.message !== undefined && fail.message !== "" ? fail.message : undefined;
    return isInfraFailure(fail, stderr)
      ? {
          verdict: "error",
          ran: tests,
          test: fail.name,
          reason: msg ?? fail.errorName ?? "test infrastructure error",
        }
      : {
          verdict: "killed",
          ran: Math.max(1, tests),
          test: fail.name,
          reason: msg ?? "test failed",
        };
  }
  if (INFRA_STDERR_RE.test(stderr) || (code !== 0 && !state.abortedOnFail)) {
    const errText = stderr.trim().slice(0, 300);
    return {
      verdict: "error",
      ran: tests,
      reason: errText !== "" ? errText : `test process exited with code ${String(code)}`,
    };
  }
  const ran = tests - (state.summary?.skipped ?? 0) - (state.summary?.todo ?? 0);
  return ran <= 0
    ? { verdict: "error", ran: 0, reason: "no runnable tests executed" }
    : { verdict: "survived", ran };
}

async function runTestFile(
  file: string,
  cwd: string,
  reporterPath: string,
  env: NodeJS.ProcessEnv,
  realRoot: string,
  scratch: string,
  remainingMs: number,
  pattern?: string,
): Promise<FileOutcome> {
  if (remainingMs <= 0) return { verdict: "timeout", ran: 0, reason: "timeout exceeded" };
  const nodeArgs = [
    "--test",
    `--test-reporter=${reporterPath}`,
    "--test-reporter-destination=stdout",
  ];
  if (pattern !== undefined) nodeArgs.push(`--test-name-pattern=${pattern}`);
  nodeArgs.push("--", file);
  const { cmd, args } = wrapCommand(realRoot, scratch, nodeArgs);

  const controller = new AbortController();
  const state: {
    timedOut: boolean;
    abortedOnFail: boolean;
    firstFail?: FailEvent;
    summary?: SummaryEvent;
    termination?: Promise<void>;
  } = {
    timedOut: false,
    abortedOnFail: false,
  };
  let stderr = "";
  let stdoutBuf = "";
  const child = spawn(cmd, args, {
    cwd,
    env,
    detached: useProcessGroups,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const timer = setTimeout(() => {
    state.timedOut = true;
    controller.abort();
  }, remainingMs);
  controller.signal.addEventListener(
    "abort",
    () => {
      state.termination ??= terminateGroup(child.pid);
    },
    { once: true },
  );

  const handleLine = (line: string) => {
    if (line.trim() === "") return;
    let parsed: ReporterEvent;
    try {
      parsed = JSON.parse(line) as ReporterEvent;
    } catch {
      return;
    }
    if (parsed.kind === "summary") state.summary = parsed;
    else if (state.firstFail === undefined) {
      state.firstFail = parsed;
      state.abortedOnFail = true;
      controller.abort();
    }
  };
  child.stdout.on("data", (chunk: Buffer) => {
    const lines = (stdoutBuf + chunk.toString("utf8")).split("\n");
    stdoutBuf = lines.pop() ?? "";
    for (const line of lines) handleLine(line);
  });
  child.stderr.on("data", (chunk: Buffer) => {
    if (stderr.length < 16_384) stderr += chunk.toString("utf8");
  });
  const code = await new Promise<number | null>((done) => {
    child.once("error", () => done(null)).once("close", done);
  });
  clearTimeout(timer);
  if (state.termination !== undefined) await state.termination;
  if (stdoutBuf.trim() !== "") handleLine(stdoutBuf);
  return interpretOutcome(state, stderr, code, remainingMs);
}

const exitCodeFor = (v: MutateVerdict): number =>
  v === "killed" ? 0 : v === "survived" ? 1 : v === "timeout" ? 124 : 3;

export async function runMutateCheck(options: MutateCheckOptions): Promise<MutateResult> {
  if (options.mutations.length === 0)
    throw usageError("at least one --mutate <dest=src> is required", "add --mutate <dest=src>");
  if (options.fast.length === 0 && options.slow.length === 0)
    throw usageError(
      "at least one --fast or --slow test file is required",
      "add --fast <test> and/or --slow <test>",
    );
  if (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0)
    throw usageError(`invalid timeout: ${String(options.timeoutMs)}`, "pass positive --timeout-s");
  const realRoot = realpathSync(resolve(options.repoRoot));
  const validated = options.mutations.map((m) =>
    validateMutation(realRoot, options.cwd ?? process.cwd(), m),
  );
  requireBwrap();
  lowerPriorityLocally();

  return withVerifySlot(
    "verify",
    async (waitedMs) => {
      const started = performance.now();
      const deadline = started + options.timeoutMs;
      return withScratchDir("ao-mutate-", ESTIMATED_SCRATCH_BYTES, async (scratch) => {
        const overlayRoot = join(scratch, "ws");
        const reporterPath = join(scratch, "mutate-reporter.mjs");
        buildOverlay(realRoot, overlayRoot, validated);
        writeFileSync(reporterPath, REPORTER_SOURCE, "utf8");
        const env = childEnvWithHook(
          join(scratch, "mutate-hook.mjs"),
          realRoot,
          overlayRoot,
          validated,
        );
        const makeResult = (
          verdict: MutateVerdict,
          extra: Partial<MutateResult>,
        ): MutateResult => ({
          verdict,
          waitedMs,
          elapsedMs: Math.round(performance.now() - started),
          fastRan: 0,
          slowRan: 0,
          exitCode: exitCodeFor(verdict),
          ...extra,
        });
        const runPhase = async (
          phase: "fast" | "slow",
          files: readonly string[],
          pattern?: string,
        ) => {
          let ran = 0;
          for (const file of files) {
            const target = resolveTestFile(overlayRoot, file);
            const outcome =
              target === null
                ? {
                    verdict: "error" as const,
                    ran: 0,
                    reason: `test file not found or escapes repo: ${file}`,
                  }
                : await runTestFile(
                    target.file,
                    target.cwd,
                    reporterPath,
                    env,
                    realRoot,
                    scratch,
                    deadline - performance.now(),
                    pattern,
                  );
            ran += outcome.ran;
            if (outcome.verdict !== "survived") {
              const counts = phase === "fast" ? { fastRan: ran } : { slowRan: ran };
              return {
                ran,
                outcome: makeResult(outcome.verdict, {
                  phase,
                  file,
                  test: outcome.test,
                  reason: outcome.reason,
                  ...counts,
                }),
              };
            }
          }
          return { ran, outcome: null };
        };
        const fast = await runPhase("fast", options.fast, options.pattern);
        if (fast.outcome !== null) return fast.outcome;
        const slow = await runPhase("slow", options.slow);
        return slow.outcome !== null
          ? { ...slow.outcome, fastRan: fast.ran }
          : makeResult("survived", { fastRan: fast.ran, slowRan: slow.ran });
      });
    },
    options.slotHost,
  );
}

function parseCliArgs(argv: readonly string[]): { options: MutateCheckOptions; json: boolean } {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: [...argv],
      strict: true,
      allowPositionals: false,
      options: {
        repo: { type: "string" },
        mutate: { type: "string", multiple: true },
        fast: { type: "string", multiple: true },
        slow: { type: "string", multiple: true },
        pattern: { type: "string" },
        "timeout-s": { type: "string" },
        json: { type: "boolean" },
      },
    });
  } catch (error) {
    throw usageError(
      error instanceof Error ? error.message : String(error),
      "run with --mutate <dest=src> [--fast <test>...] [--slow <test>...] [--pattern <regex>] [--timeout-s <secs>] [--json]",
    );
  }
  const v = parsed.values as {
    repo?: string;
    mutate?: string[];
    fast?: string[];
    slow?: string[];
    pattern?: string;
    "timeout-s"?: string;
    json?: boolean;
  };
  const timeoutRaw = v["timeout-s"] ?? String(DEFAULT_TIMEOUT_S);
  const timeoutS = Number(timeoutRaw);
  if (timeoutRaw.trim() === "" || !Number.isFinite(timeoutS) || timeoutS <= 0)
    throw usageError(
      `invalid --timeout-s value: ${timeoutRaw}`,
      "pass a positive number of seconds (default 180)",
    );
  const mutations = (v.mutate ?? []).map((raw) => {
    const idx = raw.indexOf("=");
    if (idx <= 0 || idx === raw.length - 1)
      throw usageError(`invalid --mutate value: ${raw}`, "use --mutate <relative-dest=src>");
    return { dest: raw.slice(0, idx), src: raw.slice(idx + 1) };
  });
  return {
    json: v.json === true,
    options: {
      repoRoot: v.repo ?? resolve(import.meta.dirname, "../.."),
      mutations,
      fast: v.fast ?? [],
      slow: v.slow ?? [],
      pattern: v.pattern,
      timeoutMs: timeoutS * 1_000,
    },
  };
}

if (import.meta.main) {
  try {
    const { options, json } = parseCliArgs(process.argv.slice(2));
    const result = await runMutateCheck(options);
    if (json) process.stdout.write(JSON.stringify(result) + "\n");
    else {
      const detail =
        result.test !== undefined && result.test !== ""
          ? ` (${result.phase}: ${result.file} :: ${result.test})`
          : "";
      const why = result.reason !== undefined && result.reason !== "" ? ` - ${result.reason}` : "";
      process.stdout.write(
        `${result.verdict}${detail}${why} [waited=${Math.round(result.waitedMs)}ms elapsed=${result.elapsedMs}ms fast=${result.fastRan} slow=${result.slowRan}]\n`,
      );
    }
    process.exitCode = result.exitCode;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    process.stderr.write(
      `${msg.startsWith("error:") ? msg : `error: ${msg}\naction: check arguments and retry`}\n`,
    );
    process.exitCode =
      error instanceof Error && "exitCode" in error && typeof error.exitCode === "number"
        ? error.exitCode
        : 3;
  }
}
