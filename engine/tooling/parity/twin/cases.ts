import { resolve } from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import { shellQuote } from "../shell.ts";
import { runCases, type TwinCase } from "./case-runner.ts";

async function main() {
  const { values } = parseArgs({
    options: {
      rows: { type: "string" },
      base: { type: "string", default: "origin/main" },
      case: { type: "string" },
    },
  });
  if (values.rows === undefined)
    throw new Error("pass --rows with a module exporting a cases array");
  const path = resolve(values.rows);
  const { cases } = (await import(pathToFileURL(path).href)) as { cases?: TwinCase[] };
  if (!Array.isArray(cases)) throw new Error("the rows module must export a cases array");
  const selected = cases.filter((row) => values.case === undefined || values.case === row.name);
  if (selected.length === 0)
    throw new Error("no cases selected; check the case names in the rows module");
  const { results, base } = runCases(selected, values.base);
  for (const { name, phases } of results) {
    for (const { phase, base: baseReport, failure, difference } of phases)
      process.stdout.write(
        `${failure !== undefined ? "FAIL" : "PASS"} ${name} (${phase}): base: ${baseReport}; candidate: ${failure ?? difference ?? "as expected"}\n`,
      );
    if (phases.some(({ failure }) => failure !== undefined)) {
      const args = ["--rows", values.rows, "--base", base, "--case", name];
      process.stdout.write(
        `  reproduce: pnpm -C engine exec node tooling/parity/twin/cases.ts ${args.map(shellQuote).join(" ")}\n`,
      );
      process.exitCode = 1;
    }
  }
}

if (import.meta.main)
  await main().catch((error: unknown) => {
    process.stderr.write(
      `error: ${String(error)}; action: check --rows, --base, and the fixture inputs\n`,
    );
    process.exitCode = 2;
  });
