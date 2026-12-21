import { exec } from "node:child_process";

const gates = ["format:check", "lint", "typecheck", "knip"];
const results = await Promise.all(
  gates.map(
    (gate) =>
      new Promise<{ gate: string; failed: boolean; output: string }>((resolve) => {
        exec(`pnpm run ${gate}`, { maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) =>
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
