import { parseArgs } from "node:util";

import { githubActions, type Actions } from "./release/forge.ts";
import { Failure } from "./release/publish.ts";
import { COMMAND, request } from "./release/request.ts";

const USAGE = `usage: ${COMMAND} [--publish] [--fixed <sha>] [--back-to vX.Y.Z --reason <line>] [--deadline <minutes>]`;

const options = {
  publish: { type: "boolean", default: false },
  fixed: { type: "string" },
  "back-to": { type: "string" },
  reason: { type: "string" },
  deadline: { type: "string", default: "40" },
} as const;

function parse(argv: string[]) {
  try {
    const { positionals, values } = parseArgs({ args: argv, allowPositionals: true, options });
    const minutes = Number(values.deadline);
    const back = values["back-to"] !== undefined;
    const valid =
      positionals.length === 1 &&
      positionals[0] === "request" &&
      minutes > 0 &&
      back === (values.reason !== undefined) &&
      !(back && values.fixed !== undefined);
    if (valid) return { values, deadline: minutes * 60_000 };
  } catch {
    // An unknown or malformed flag is a usage error like any other.
  }
  throw new Failure("usage", USAGE, COMMAND);
}

/**
 * Asks for a release (or a rollback) of main and waits until stable has it. Progress goes to stderr; stdout
 * gets one final line. Exit code 0 for released, included, nothing and dry run; 1 for failed.
 */
export async function main(argv: string[], actions: Actions = githubActions()): Promise<number> {
  let line: string;
  try {
    const { values, deadline } = parse(argv);
    line = await request({
      repo: process.cwd(),
      remote: "origin",
      publish: values.publish,
      fixed: values.fixed,
      backTo: values["back-to"],
      reason: values.reason,
      deadline,
      actions,
      now: Date.now,
      sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
      say: (text) => void process.stderr.write(`${text}\n`),
    });
  } catch (error) {
    const failure =
      error instanceof Failure
        ? error
        : new Failure("request", error instanceof Error ? error.message : String(error), COMMAND);
    const cause = failure.message.replaceAll(/\s*\n\s*/gu, " ");
    process.stdout.write(
      `failed at ${failure.step}: ${cause}; action: ${failure.action ?? COMMAND}\n`,
    );
    return 1;
  }
  process.stdout.write(`${line}\n`);
  return 0;
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
