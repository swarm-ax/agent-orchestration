import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve } from "node:path";

import {
  inputDigest,
  resolveBuildStamp,
  verifySourceHash,
  type BuildStamp,
} from "./build-identity.ts";
import { lowerPriorityLocally, withVerifySlot } from "./local-priority.ts";
import {
  buildCachePath,
  cacheDirectory,
  scriptcCacheLimit,
  withBuildOutput,
} from "./native-build-cache.ts";
import { readLowering, STREAM_FLAGS_ACTION } from "./native-build-lowering.ts";
import { guardNativeIr, INTL_ACTION } from "./parity/scriptc-map-iter-guard.ts";
import { withScratchDir } from "./scratch-dir.ts";

const BUILD_SCRATCH_BYTES = 400 * 2 ** 20;
const CHECK_SCRATCH_BYTES = 64 * 2 ** 20;

const targets = {
  "linux-x64-gnu": "x86_64-linux-gnu.2.34",
  "linux-x64-musl": "x86_64-linux-musl",
  "linux-arm64-gnu": "aarch64-linux-gnu.2.34",
  "linux-arm64-musl": "aarch64-linux-musl",
  "darwin-arm64": "aarch64-macos",
};

type Target = keyof typeof targets;
type Diagnostic = {
  severity: string;
  scope?: string;
  code: string;
  message: string;
  file?: string;
  line?: number;
  column?: number;
  hint?: string;
};

function isTarget(value: string): value is Target {
  return Object.hasOwn(targets, value);
}

function hostTarget(): Target {
  const libc = process.report.getReport() as { header: { glibcVersionRuntime?: string } };
  const abi =
    process.platform === "linux"
      ? (libc.header.glibcVersionRuntime ?? "") !== ""
        ? "-gnu"
        : "-musl"
      : "";
  const host = `${process.platform}-${process.arch}${abi}`;
  if (!isTarget(host)) throw new Error(`Unsupported native build host: ${host}`);
  return host;
}

function verifyHeader(path: string, target: Target): void {
  const data = readFileSync(path);
  const arm = target.includes("arm64");
  let valid: boolean;
  if (target.startsWith("darwin")) {
    valid =
      data.readUInt32LE(0) === 0xfeedfacf &&
      data.readUInt32LE(4) === 0x0100000c &&
      data.readUInt32LE(12) === 2; // MH_EXECUTE
  } else {
    valid =
      data.subarray(0, 7).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1])) &&
      [2, 3].includes(data.readUInt16LE(16)) &&
      data.readUInt16LE(18) === (arm ? 183 : 62);
    if (valid) {
      let interpreter = "";
      const table = Number(data.readBigUInt64LE(32));
      const stride = data.readUInt16LE(54);
      const entries = data.readUInt16LE(56);
      for (let index = 0; index < entries; index++) {
        const header = table + index * stride;
        if (data.readUInt32LE(header) !== 3) continue; // PT_INTERP
        const start = Number(data.readBigUInt64LE(header + 8));
        const size = Number(data.readBigUInt64LE(header + 32));
        interpreter = data.toString("ascii", start, start + size - 1);
        break;
      }
      const gnuLoader = arm ? "/lib/ld-linux-aarch64.so.1" : "/lib64/ld-linux-x86-64.so.2";
      const muslLoader = arm ? "/lib/ld-musl-aarch64.so.1" : "/lib/ld-musl-x86_64.so.1";
      valid = target.endsWith("-gnu")
        ? interpreter === gnuLoader
        : interpreter === "" || interpreter === muslLoader;
    }
  }
  if (!valid) throw new Error(`${path}: executable header does not match ${target}`);
}

const nativeEntry = "src/native.ts";
const timingAsked = (process.env.SCRIPTC_TIMING ?? "") !== "";
const extraEntries = [
  "tooling/projection-parity.ts",
  "src/index-store/entry.ts",
  // Prepared for keyed calls in the binary (KEYED_PYTHON in parity/must-native-keyed.ts); not wired yet.
  "src/idempotency-sqlite.ts",
];
const coverageCommand = "cd engine && pnpm exec node tooling/native-build.ts --coverage-only";

function printDiagnostic(diagnostic: Diagnostic, entry: string, annotate: boolean): void {
  const named = diagnostic.file ?? "";
  const label = named !== "" ? `${named}:${diagnostic.line}:${diagnostic.column}` : entry;
  console.error(`${label}: ${diagnostic.code}: ${diagnostic.message}`);
  if ((diagnostic.hint ?? "") !== "") console.error(diagnostic.hint);
  if (!annotate) return;
  const data = (text: string) =>
    text.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
  const property = (text: string) => data(text).replaceAll(":", "%3A").replaceAll(",", "%2C");
  const root = resolve(import.meta.dirname, "../..");
  const file = relative(root, resolve(named !== "" ? named : entry));
  const where = `file=${property(file)},line=${diagnostic.line ?? 1},col=${diagnostic.column ?? 1}`;
  console.log(`::error ${where}::${data(`${diagnostic.code}: ${diagnostic.message}`)}`);
}

function coverageDiagnostic(diagnostic: Diagnostic): Diagnostic {
  // Unsupported Intl members are reported by the frontend before the IR guard can inspect them.
  if (
    diagnostic.code === "SC2020" &&
    diagnostic.scope === "reached" &&
    /^'(?:new )?Intl(?:[.']|$)/u.test(diagnostic.message)
  )
    return { ...diagnostic, code: "SC3002", message: `${diagnostic.message}. ${INTL_ACTION}` };
  return diagnostic;
}

const MAX_OUTPUT = 16 * 1024 * 1024;

type Compiled = { status: number | null; stdout: string; stderr: string; error?: Error };

const compilerArgs = (command: "coverage" | "build", args: string[], entry: string) => [
  command,
  entry,
  "--node-islands",
  "off",
  "--print",
  "diagnostics",
  ...args,
];

/** Runs without blocking the event loop, so the IR guard's time limit can fire during the run. */
async function coverage(env: NodeJS.ProcessEnv, entry = nativeEntry): Promise<void> {
  const args = compilerArgs("coverage", ["--fail-on", "divergences"], entry);
  const result = await new Promise<Compiled>((done, failed) => {
    // No stdin, as a compiler that reads it must see its end.
    const child = spawn("scriptc", args, { env, stdio: ["ignore", "pipe", "pipe"] });
    const chunks = { stdout: [] as Buffer[], stderr: [] as Buffer[] };
    let size = 0;
    let error: Error | undefined;
    for (const name of ["stdout", "stderr"] as const)
      child[name].on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size <= MAX_OUTPUT) return void chunks[name].push(chunk);
        error = new Error(`scriptc coverage output is over ${MAX_OUTPUT} bytes (ENOBUFS)`);
        // Closing both ends too: a descendant may keep them open after the child dies.
        child.stdout.destroy();
        child.stderr.destroy();
        child.kill();
      });
    child.once("error", failed).once("close", (status) => {
      const text = (name: keyof typeof chunks) => Buffer.concat(chunks[name]).toString("utf8");
      done({ status, stdout: text("stdout"), stderr: text("stderr"), ...(error && { error }) });
    });
  });
  compiled("coverage", entry, env, result);
}

function build(args: string[], env: NodeJS.ProcessEnv): string {
  const result = spawnSync("scriptc", compilerArgs("build", args, nativeEntry), {
    encoding: "utf8",
    env,
    maxBuffer: MAX_OUTPUT,
  });
  return compiled("build", nativeEntry, env, result);
}

/** Reports a finished compiler run and returns its stderr, or throws on any failure. */
function compiled(
  command: "coverage" | "build",
  entry: string,
  env: NodeJS.ProcessEnv,
  result: Compiled,
): string {
  if (result.error) throw result.error;
  const shown = timingAsked ? result.stderr : readLowering(result.stderr).messages;
  if (shown) process.stderr.write(shown);
  let report: {
    schema: string;
    schemaVersion: number;
    command: string;
    success: boolean;
    diagnostics: Diagnostic[];
  };
  try {
    report = JSON.parse(result.stdout) as typeof report;
    if (
      report.schema !== "scriptc-diagnostics" ||
      report.schemaVersion !== 1 ||
      report.command !== command ||
      typeof report.success !== "boolean" ||
      !Array.isArray(report.diagnostics)
    )
      throw new Error("Unexpected diagnostics schema");
  } catch (error) {
    throw new Error(
      `scriptc ${command} returned invalid diagnostics (exit ${result.status}): ${result.stdout}`,
      { cause: error },
    );
  }
  const errors = report.diagnostics.filter((diagnostic) => diagnostic.severity === "error");
  if (result.status !== 0 || !report.success || errors.length > 0) {
    for (const diagnostic of errors.length ? errors : report.diagnostics)
      printDiagnostic(
        command === "coverage" ? coverageDiagnostic(diagnostic) : diagnostic,
        entry,
        env.GITHUB_ACTIONS === "true",
      );
    const repeat = command === "coverage" ? `; repeat locally: ${coverageCommand}` : "";
    throw new Error(
      `scriptc ${command} failed (exit ${result.status}, ${errors.length} error diagnostic(s)) in ${entry}${repeat}`,
    );
  }
  console.log(`scriptc ${command} ${entry}: 0 error diagnostics`);
  return result.stderr;
}

function guardLowering(stderr: string): void {
  const { verdict } = readLowering(stderr);
  if (verdict === "twice") throw new Error(STREAM_FLAGS_ACTION);
  // On stdout: daemon-client-benchmark.ts fails a build that writes to stderr.
  if (verdict === "unknown")
    console.log(
      "warning: scriptc printed no SCRIPTC_TIMING records, so a second lowering (stream-flags) goes unseen; action: update tooling/native-build-lowering.ts to the new output",
    );
}

function stampDefines({
  engineVersion = "",
  sourceTree = "",
  sourceHash = "",
}: BuildStamp): string[] {
  return [
    `--define=process.env.AO_BUILD_ENGINE_VERSION=${JSON.stringify(engineVersion)}`,
    `--define=process.env.AO_BUILD_SOURCE_TREE=${JSON.stringify(sourceTree)}`,
    `--define=process.env.COMPILED_ENGINE_SOURCE_HASH=${JSON.stringify(sourceHash)}`,
  ];
}

const buildUsage =
  "Usage: pnpm check:native, native-build.ts --coverage-only, or pnpm build:native <native|target> <output> [--coverage-out|--skip-coverage <receipt>] [--emit-lowered|--from-lowered <path>]";

function optionPaths(options: string[]): Map<string, string> {
  const paths = new Map<string, string>();
  for (let i = 0; i < options.length; i += 2) {
    const flag = options[i] ?? "";
    const path = options[i + 1];
    if (
      !["--coverage-out", "--skip-coverage", "--emit-lowered", "--from-lowered"].includes(flag) ||
      paths.has(flag) ||
      path === undefined ||
      path === "" ||
      path.startsWith("--")
    ) {
      throw new Error(buildUsage);
    }
    paths.set(flag, resolve(path));
  }
  return paths;
}

function buildOptions(args: string[], host: Target) {
  const [requested, output, ...options] = args;
  const paths = optionPaths(options);
  const coverageIn = paths.get("--skip-coverage");
  const coverageOut = paths.get("--coverage-out");
  const emitLowered = paths.get("--emit-lowered");
  const fromLowered = paths.get("--from-lowered");
  if (
    (requested === undefined) !== (output === undefined) ||
    (coverageIn !== undefined && coverageOut !== undefined) ||
    (emitLowered !== undefined && fromLowered !== undefined)
  ) {
    throw new Error(buildUsage);
  }
  const target = requested === undefined || requested === "native" ? host : requested;
  if (!isTarget(target)) {
    throw new Error(
      `Unsupported native target ${target}; choose from ${Object.keys(targets).join(", ")}`,
    );
  }
  if (coverageIn !== undefined && target === host) {
    throw new Error("Only cross-builds can reuse coverage receipts.");
  }
  const receipt = coverageIn ?? coverageOut;
  const executable = output === undefined ? undefined : resolve(output);
  if (receipt !== undefined && receipt === executable) {
    throw new Error("The coverage receipt and executable must have different paths.");
  }
  const lowered = emitLowered ?? fromLowered;
  if (lowered !== undefined && [executable, receipt].includes(lowered)) {
    throw new Error("The lowered file, executable and coverage receipt must have different paths.");
  }
  const loweredArgs = [];
  if (fromLowered !== undefined)
    loweredArgs.push("--from-lowered", fromLowered, "--from-lowered-accept=options");
  return { target, output, coverageIn, coverageOut, emitLowered, loweredArgs };
}

function publish(source: string, output: string, mode?: number): void {
  const path = resolve(output);
  const temporary = mkdtempSync(join(dirname(path), ".orch-build-"));
  try {
    const staged = join(temporary, "orch");
    copyFileSync(source, staged);
    if (mode !== undefined) chmodSync(staged, mode);
    renameSync(staged, path);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  if (process.platform === "win32") {
    throw new Error("Windows is not supported; supported platforms are Linux and macOS");
  }
  const host = hostTarget();
  const args = process.argv.slice(2);
  const coverageOnly = args.length === 1 && args[0] === "--coverage-only";
  const { target, output, coverageIn, coverageOut, emitLowered, loweredArgs } = buildOptions(
    coverageOnly ? [] : args,
    host,
  );
  lowerPriorityLocally();
  const estimate = output !== undefined ? BUILD_SCRATCH_BYTES : CHECK_SCRATCH_BYTES;
  const configuredCache = buildCachePath(output !== undefined);
  await withVerifySlot("native-build", () =>
    withScratchDir("ao-scriptc-", estimate, async (state) => {
      const cache = cacheDirectory(configuredCache, join(state, "cache"));
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        SCRIPTC_CHECKER_SERVER: "0",
        SCRIPTC_CODEGEN_SERVER: "0",
        SCRIPTC_STATE_DIR: join(state, "state"),
        SCRIPTC_CACHE_DIR: cache,
        SCRIPTC_CACHE_MAX_MB: scriptcCacheLimit(),
        ZIG_LOCAL_CACHE_DIR: cacheDirectory(process.env.ZIG_LOCAL_CACHE_DIR, join(state, "zig")),
      };
      delete env.SCRIPTC_TARGET;
      delete env.SCRIPTC_RUNTIME_PACK;
      env.ZIG_GLOBAL_CACHE_DIR ??= join(state, "zig-global");
      const before = inputDigest();
      if (coverageIn !== undefined) {
        if (readFileSync(coverageIn, "utf8") !== before + "\n")
          throw new Error(
            "Native coverage receipt does not match the current inputs; rebuild the host.",
          );
      } else {
        // Check ICU availability and scriptc#5798 on the same emitted IR.
        const guard = guardNativeIr([nativeEntry, ...extraEntries], env, state);
        // The guard can fail during a coverage run; the await below reports it.
        guard.catch(() => undefined);
        try {
          await coverage(env);
          if (coverageOnly) for (const entry of extraEntries) await coverage(env, entry);
        } finally {
          await guard.catch(() => undefined);
        }
        await guard;
      }
      if (output !== undefined) {
        if (target !== host) {
          const require = createRequire(new URL("./cross/package.json", import.meta.url));
          const pack = dirname(require.resolve(`@scriptc/runtime-${target}/runtime-pack.json`));
          Object.assign(env, { SCRIPTC_TARGET: targets[target], SCRIPTC_RUNTIME_PACK: pack });
        }
        const stamp = resolveBuildStamp(before);
        // Another build trusts a lowered file, so its path gets only a program that passed the guard.
        const lowered = join(state, "lowered");
        if (emitLowered !== undefined) loweredArgs.push("--emit-lowered", lowered);
        withBuildOutput(cache, state, nativeEntry, target, (binary, compilerState) => {
          const stderr = build(
            [...stampDefines(stamp), ...loweredArgs, "--strip", "--no-keep-llvm", "-o", binary],
            { ...env, SCRIPTC_STATE_DIR: compilerState, SCRIPTC_TIMING: "1" },
          );
          guardLowering(stderr);
          verifyHeader(binary, target);
          if (inputDigest() !== before)
            throw new Error("Native build inputs changed; rerun the build.");
          if (stamp.sourceHash !== undefined) verifySourceHash(stamp.sourceHash);
          if (emitLowered !== undefined) {
            mkdirSync(dirname(emitLowered), { recursive: true });
            publish(lowered, emitLowered);
          }
          publish(binary, output, 0o755);
          if (coverageOut !== undefined) writeFileSync(coverageOut, before + "\n", { flag: "wx" });
          console.log(`${target}: ${statSync(binary).size} bytes`);
        });
      } else if (inputDigest() !== before) {
        throw new Error("Native coverage inputs changed; rerun the check.");
      }
    }),
  );
}

await main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
