import { exec } from "node:child_process";

const gates = new Map([
  ["format:check", "pnpm run format:check"],
  ["lint", "pnpm run lint"],
  ["typecheck", "pnpm run typecheck"],
  ["knip", "pnpm run knip"],
  ["forge-call-guard", "node tooling/forge-call-guard.ts"],
  ["clone-guard", "node tooling/clone-guard.ts"],
]);
const results = await Promise.all(
  [...gates].map(
    ([gate, command]) =>
      new Promise<{ gate: string; failed: boolean; output: string }>((resolve) => {
        exec(command, { maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) =>
          resolve({
            gate,
            failed: error !== null,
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

for (const { gate, failed, output } of results) {
  console.log(`${gate} ${failed ? "failed" : "passed"}`);
  if (failed) {
    console.error(output);
    process.exitCode = 1;
  }
}
