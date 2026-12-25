import { exec } from "node:child_process";

const gates = new Map([
  ["format:check", "pnpm run format:check"],
  ["lint", "pnpm run lint"],
  ["typecheck", "pnpm run typecheck"],
  ["knip", "pnpm run knip"],
  ["forge-call-guard", "node tooling/forge-call-guard.ts"],
  ["clone-guard", "node tooling/clone-guard.ts"],
  ["engine:marker", "node tooling/engine-marker.ts --check"],
]);
const warningGates = new Set(["engine:marker"]);
const results = await Promise.all(
  [...gates].map(
    ([gate, command]) =>
      new Promise<{ gate: string; failed: boolean; code: number; output: string }>((resolve) => {
        exec(command, { maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) =>
          resolve({
            gate,
            failed: error !== null,
            code: typeof error?.code === "number" ? error.code : error === null ? 0 : 1,
            output: [
              stdout.trim(),
              stderr.trim(),
              error?.killed === true ? error.message : undefined,
            ]
              .filter(Boolean)
              .join("\n"),
          }),
        );
      }),
  ),
);

for (const { gate, failed, code, output } of results) {
  if (warningGates.has(gate)) {
    console.log(`${gate} ${failed ? "warned" : "passed"}`);
    console.log(`${gate} would-hold=${failed && code === 1 ? 1 : 0}`);
    if (failed && output !== "") console.warn(output);
    continue;
  }
  console.log(`${gate} ${failed ? "failed" : "passed"}`);
  if (failed) {
    console.error(output);
    process.exitCode = 1;
  }
}
