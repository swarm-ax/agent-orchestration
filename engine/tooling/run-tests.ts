import { spawnSync } from "node:child_process";
import { globSync } from "node:fs";

const files = globSync("**/*.test.ts", { exclude: ["**/node_modules/**"] }).sort();
const processTests = files.filter((file) => file.endsWith(".process.test.ts"));
const exclusiveTests: string[] = processTests.filter(
  (file) => file === "src/daemon.process.test.ts",
);
const parallelProcessTests = processTests.filter((file) => !exclusiveTests.includes(file));
const unitTests = files.filter((file) => !file.endsWith(".process.test.ts"));
const groups: [string, string[], string[]][] = [
  ["unit", unitTests, []],
  ["process", parallelProcessTests, ["--test-concurrency=4"]],
  ["exclusive process", exclusiveTests, ["--test-concurrency=1"]],
];
for (const [label, paths, options] of groups) {
  if (paths.length === 0) continue;
  console.log(`Running ${label} tests (${paths.length} files)`);
  const result = spawnSync(process.execPath, ["--test", ...options, ...paths], {
    stdio: "inherit",
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    process.exitCode = result.status ?? 1;
    break;
  }
}
