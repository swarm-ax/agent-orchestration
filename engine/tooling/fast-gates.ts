import { exec } from "node:child_process";

import { localWorkerCap, lowerPriorityLocally, withVerifySlot } from "./local-priority.ts";
import { scratchChildEnv } from "./scratch-root.ts";

type Logger = { log(line: string): void; warn(line: string): void; error(line: string): void };
const defaultGates = new Map([
  ["format:check", "pnpm run format:check"],
  ["lint", "pnpm run lint"],
  ["typecheck", "pnpm run typecheck"],
  ["knip", "pnpm run knip"],
  ["forge-call-guard", "node tooling/forge-call-guard.ts"],
  ["clone-guard", "node tooling/clone-guard.ts"],
  ["node-pin-check", "node tooling/parity/node-pin-check.ts"],
  ["engine:marker", "node tooling/engine-marker.ts --check"],
]);
const defaultWarningGates = new Set(["engine:marker"]);

export async function runGates(
  gates: ReadonlyMap<string, string> = defaultGates,
  warningGates: ReadonlySet<string> = defaultWarningGates,
  logger: Logger = console,
): Promise<number> {
  const setting =
    (process.env["CI"] ?? "") === "" ? process.env["AO_ENGINE_FAST_GATE_WORKERS"] : undefined;
  const workers = setting === undefined || setting === "" ? undefined : Number(setting);
  if (workers !== undefined && (!Number.isSafeInteger(workers) || workers < 1))
    throw new Error("AO_ENGINE_FAST_GATE_WORKERS must be a positive integer");
  const env = scratchChildEnv();
  const run = ([gate, command]: [string, string]) =>
    new Promise<{ gate: string; failed: boolean; code: number; output: string }>((resolve) => {
      exec(command, { maxBuffer: 8 * 1024 * 1024, env }, (error, stdout, stderr) =>
        resolve({
          gate,
          failed: error !== null,
          code: typeof error?.code === "number" ? error.code : error === null ? 0 : 1,
          output: [stdout.trim(), stderr.trim(), error?.killed === true ? error.message : undefined]
            .filter(Boolean)
            .join("\n"),
        }),
      );
    });
  const entries = [...gates];
  const limit = localWorkerCap(entries.length, workers);
  const results: Awaited<ReturnType<typeof run>>[] = [];
  for (let start = 0; start < entries.length; start += limit) {
    results.push(...(await Promise.all(entries.slice(start, start + limit).map(run))));
  }
  let exitCode = 0;
  for (const { gate, failed, code, output } of results) {
    if (warningGates.has(gate)) {
      logger.log(`${gate} ${failed ? "warned" : "passed"}`);
      logger.log(`${gate} would-hold=${failed ? 1 : 0} exit=${code}`);
      if (failed && output !== "") logger.warn(output);
      continue;
    }
    logger.log(`${gate} ${failed ? "failed" : "passed"}`);
    if (failed) {
      logger.error(output);
      exitCode = 1;
    }
  }
  return exitCode;
}

if (import.meta.main) {
  lowerPriorityLocally();
  process.exitCode = await withVerifySlot("verify", () => runGates());
}
