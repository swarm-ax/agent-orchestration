import {
  accessSync,
  constants,
  globSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statfsSync,
} from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { finished } from "node:stream/promises";
import { run } from "node:test";
import { spec } from "node:test/reporters";

function readText(path: string): string {
  try {
    return readFileSync(path, "utf8").trim();
  } catch {
    return "";
  }
}

function quotaConcurrency(available: number): number {
  if (process.platform !== "linux") return available;
  let limit = available;
  const root = "/sys/fs/cgroup";
  const membership = readText("/proc/self/cgroup")
    .split("\n")
    .find((line) => line.startsWith("0::"));
  const relative = membership?.slice(3) ?? "/";
  let directory = resolve(root, "." + relative);
  if (directory !== root && !directory.startsWith(root + "/")) directory = root;
  for (;;) {
    const [quota = 0, period = 0] = readText(join(directory, "cpu.max")).split(/\s+/u).map(Number);
    if (quota > 0 && period > 0) {
      limit = Math.min(limit, Math.max(1, Math.floor(quota / period)));
    }
    if (directory === root) return limit;
    directory = dirname(directory);
  }
}

function testConcurrency(override: string | undefined): number {
  if (override === undefined || override === "") return quotaConcurrency(availableParallelism());
  const count = Number(override);
  if (!/^\d+$/u.test(override) || !Number.isSafeInteger(count) || count < 1) {
    throw new Error("AO_ENGINE_TEST_CONCURRENCY must be a positive integer");
  }
  return count;
}

function temporaryRoot(): string {
  const override = process.env.AO_TEST_TMPDIR;
  if (override !== undefined && override !== "") return resolve(override);
  if (process.platform === "linux") {
    try {
      accessSync("/dev/shm", constants.W_OK | constants.X_OK);
      const { bavail, bsize } = statfsSync("/dev/shm");
      const mount = readText("/proc/self/mounts")
        .split("\n")
        .find((line) => line.split(" ")[1] === "/dev/shm");
      if (
        bavail * bsize >= 2 ** 30 &&
        mount?.split(" ")[3]?.split(",").includes("noexec") === false
      ) {
        return "/dev/shm";
      }
    } catch {
      return tmpdir();
    }
  }
  return tmpdir();
}

const files = globSync("**/*.test.ts", { exclude: ["**/node_modules/**"] }).sort();
const processTests = files.filter((file) => file.endsWith(".process.test.ts"));
const exclusiveTests: string[] = processTests.filter(
  (file) => file === "src/daemon.process.test.ts",
);
const parallelProcessTests = processTests.filter((file) => !exclusiveTests.includes(file));
const unitTests = files.filter((file) => !file.endsWith(".process.test.ts"));
const override = process.env.AO_ENGINE_TEST_CONCURRENCY;
const concurrency = testConcurrency(override);
const processConcurrency =
  override !== undefined && override !== "" ? concurrency : Math.min(concurrency, 4);
const groups: [string, string[], number][] = [
  ["unit", unitTests, concurrency],
  ["process", parallelProcessTests, processConcurrency],
  ["exclusive process", exclusiveTests, 1],
];
const scratch = mkdtempSync(join(temporaryRoot(), "ao-engine-"));
const env = {
  ...process.env,
  TMPDIR: scratch,
  TMP: scratch,
  TEMP: scratch,
  AO_TEST_TMPDIR: scratch,
};
const controller = new AbortController();
function interrupt(signal: NodeJS.Signals) {
  process.exitCode = signal === "SIGINT" ? 130 : 143;
  controller.abort();
}

process.on("SIGINT", interrupt);
process.on("SIGTERM", interrupt);
try {
  for (const [label, paths, limit] of groups) {
    if (controller.signal.aborted) break;
    if (paths.length === 0) continue;
    console.log(`Running ${label} tests (${paths.length} files, concurrency ${limit})`);
    const tests = run({ files: paths, concurrency: limit, signal: controller.signal, env });
    tests.on("test:fail", () => {
      process.exitCode ??= 1;
    });
    const report = tests.compose(spec);
    report.pipe(process.stdout, { end: false });
    await finished(report);
    if (process.exitCode !== undefined) break;
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
