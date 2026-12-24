import { Buffer } from "node:buffer";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  accessSync,
  chmodSync,
  constants,
  copyFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { scratchRoot } from "./scratch-root.ts";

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

function inputDigest(): string {
  // tooling/guard is compiled into the binary through the `hook pre-tool-use` entry.
  const files = ["src", "tooling/guard"]
    .flatMap((root) => readdirSync(root, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .concat(
      "package.json",
      "pnpm-lock.yaml",
      "pnpm-workspace.yaml",
      "tsconfig.json",
      "tooling/cross/pnpm-lock.yaml",
    );
  const hash = createHash("sha256");
  for (const file of files.sort()) {
    hash
      .update(file)
      .update("\0")
      .update(createHash("sha256").update(readFileSync(file)).digest());
  }
  return hash.digest("hex");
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

const extraEntries = ["tooling/projection-parity.ts", "src/index-store/entry.ts"];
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
  const root = fileURLToPath(new URL("../..", import.meta.url));
  const file = relative(root, resolve(named !== "" ? named : entry));
  const where = `file=${property(file)},line=${diagnostic.line ?? 1},col=${diagnostic.column ?? 1}`;
  console.log(`::error ${where}::${data(`${diagnostic.code}: ${diagnostic.message}`)}`);
}

function compile(
  command: "coverage" | "build",
  args: string[],
  env: NodeJS.ProcessEnv,
  entry = "src/native.ts",
): void {
  const result = spawnSync(
    "scriptc",
    [command, entry, "--node-islands", "off", "--print", "diagnostics", ...args],
    { encoding: "utf8", env, maxBuffer: 16 * 1024 * 1024 },
  );
  if (result.error) throw result.error;
  if (result.stderr) process.stderr.write(result.stderr);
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
      printDiagnostic(diagnostic, entry, env.GITHUB_ACTIONS === "true");
    const repeat = command === "coverage" ? `; repeat locally: ${coverageCommand}` : "";
    throw new Error(
      `scriptc ${command} failed (exit ${result.status}, ${errors.length} error diagnostic(s)) in ${entry}${repeat}`,
    );
  }
  console.log(`scriptc ${command} ${entry}: 0 error diagnostics`);
}

const versionNumber = "(?:0|[1-9][0-9]{0,8})";
const versionPrerelease = "(?:-[0-9A-Za-z]{1,16}(?:\\.[0-9A-Za-z]{1,16}){0,2})?";
const versionPattern = new RegExp(
  `^${versionNumber}\\.${versionNumber}\\.${versionNumber}${versionPrerelease}$`,
  "u",
);
const gitTreePattern = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;

function commitTree(root: string): string {
  // A broken .git must fail here instead of selecting a repository around this checkout.
  const env = { ...process.env, GIT_CEILING_DIRECTORIES: dirname(root) };
  const args = ["rev-parse", "HEAD^{tree}"];
  const git = spawnSync("git", args, { cwd: root, encoding: "utf8", env });
  if (git.status === 0) return git.stdout.trim();
  throw new Error(
    `Cannot read the source tree of ${root}: ${git.error?.message ?? git.stderr.trim()}; action: correct the git checkout or set AO_BUILD_SOURCE_TREE`,
  );
}

function stampDefines(fallbackTree: string): string[] {
  const rawVersion = process.env.AO_BUILD_ENGINE_VERSION;
  const skillPath = new URL("../../skills/agent-orchestration/SKILL.md", import.meta.url);
  const frontMatter =
    /^---\r?\n([\s\S]*?)\r?\n---/u.exec(readFileSync(skillPath, "utf8"))?.[1] ?? "";
  const engineVersion =
    rawVersion ?? /^ {2}version: *"([0-9]+\.[0-9]+\.[0-9]+)"\s*$/mu.exec(frontMatter)?.[1] ?? "";
  if (!versionPattern.test(engineVersion)) {
    throw new Error(`Invalid AO_BUILD_ENGINE_VERSION: ${JSON.stringify(engineVersion)}`);
  }
  const rawTree = process.env.AO_BUILD_SOURCE_TREE;
  let sourceTree: string;
  if (rawTree !== undefined) {
    sourceTree = rawTree;
  } else {
    const root = fileURLToPath(new URL("../..", import.meta.url)).replace(/\/$/u, "");
    const found = lstatSync(join(root, ".git"), { throwIfNoEntry: false });
    sourceTree = found === undefined ? fallbackTree : commitTree(root);
  }
  if (!gitTreePattern.test(sourceTree)) {
    throw new Error(`Invalid AO_BUILD_SOURCE_TREE: ${JSON.stringify(sourceTree)}`);
  }
  return [
    `--define=process.env.AO_BUILD_ENGINE_VERSION=${JSON.stringify(engineVersion)}`,
    `--define=process.env.AO_BUILD_SOURCE_TREE=${JSON.stringify(sourceTree)}`,
  ];
}

function buildOptions(args: string[], host: Target) {
  const [requested, output, flag, receipt, extra] = args;
  if (
    extra !== undefined ||
    (requested === undefined) !== (output === undefined) ||
    (flag === undefined) !== (receipt === undefined) ||
    (flag !== undefined && flag !== "--coverage-out" && flag !== "--skip-coverage")
  ) {
    throw new Error(
      "Usage: pnpm check:native, native-build.ts --coverage-only, or pnpm build:native <native|target> <output> [--coverage-out|--skip-coverage <receipt>]",
    );
  }
  const target = requested === undefined || requested === "native" ? host : requested;
  if (!isTarget(target)) {
    throw new Error(
      `Unsupported native target ${target}; choose from ${Object.keys(targets).join(", ")}`,
    );
  }
  if (
    (flag === "--coverage-out" && target !== host) ||
    (flag === "--skip-coverage" && target === host)
  ) {
    throw new Error(
      "Only host builds can write coverage receipts and only cross-builds can reuse them.",
    );
  }
  if (receipt !== undefined && output !== undefined && resolve(receipt) === resolve(output)) {
    throw new Error("The coverage receipt and executable must have different paths.");
  }
  return {
    target,
    output,
    coverageIn: flag === "--skip-coverage" ? receipt : undefined,
    coverageOut: flag === "--coverage-out" ? receipt : undefined,
  };
}

function cacheDirectory(configured: string | undefined, fallback: string): string {
  if (configured !== undefined && configured !== "") {
    const path = resolve(configured);
    try {
      mkdirSync(path, { mode: 0o700, recursive: true });
      const entry = lstatSync(path);
      if (entry.isDirectory()) {
        accessSync(path, constants.W_OK | constants.X_OK);
        if ((entry.mode & 0o7777) !== 0o700) chmodSync(path, 0o700);
        return path;
      }
    } catch {
      // An unavailable cache must not prevent an isolated build.
    }
  }
  mkdirSync(fallback, { mode: 0o700 });
  return fallback;
}

function main(): void {
  if (process.platform === "win32") {
    throw new Error("Windows is not supported; supported platforms are Linux and macOS");
  }
  const host = hostTarget();
  const args = process.argv.slice(2);
  const coverageOnly = args.length === 1 && args[0] === "--coverage-only";
  const { target, output, coverageIn, coverageOut } = buildOptions(coverageOnly ? [] : args, host);
  const state = mkdtempSync(join(scratchRoot(), "ao-scriptc-"));
  try {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      TMPDIR: state,
      TMP: state,
      TEMP: state,
      SCRIPTC_CHECKER_SERVER: "0",
      SCRIPTC_CODEGEN_SERVER: "0",
      SCRIPTC_STATE_DIR: join(state, "state"),
      SCRIPTC_CACHE_DIR: cacheDirectory(process.env.SCRIPTC_CACHE_DIR, join(state, "cache")),
      SCRIPTC_CACHE_MAX_MB: "64",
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
      compile("coverage", ["--fail-on", "divergences"], env);
      if (coverageOnly)
        for (const entry of extraEntries)
          compile("coverage", ["--fail-on", "divergences"], env, entry);
    }
    if (output !== undefined) {
      if (target !== host) {
        const require = createRequire(new URL("./cross/package.json", import.meta.url));
        const pack = dirname(require.resolve(`@scriptc/runtime-${target}/runtime-pack.json`));
        Object.assign(env, { SCRIPTC_TARGET: targets[target], SCRIPTC_RUNTIME_PACK: pack });
      }
      const binary = join(state, "orch");
      compile("build", [...stampDefines(before), "--strip", "--no-keep-llvm", "-o", binary], env);
      verifyHeader(binary, target);
      if (inputDigest() !== before)
        throw new Error("Native build inputs changed; rerun the build.");
      copyFileSync(binary, resolve(output));
      chmodSync(resolve(output), 0o755);
      if (coverageOut !== undefined) writeFileSync(coverageOut, before + "\n", { flag: "wx" });
      console.log(`${target}: ${statSync(binary).size} bytes`);
    } else if (inputDigest() !== before) {
      throw new Error("Native coverage inputs changed; rerun the check.");
    }
  } finally {
    rmSync(state, { force: true, recursive: true });
  }
}

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
