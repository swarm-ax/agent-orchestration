import process from "node:process";
import { parseArgs } from "node:util";

import { harnesses } from "./install-config.ts";
import { installMcp, tokenHelper, type InstallOptions } from "./install.ts";

// `orch mcp <flags>`: `--install` (see install.ts) and the `--token-helper` the installed
// configs call. `orch mcp` with no flags still serves stdio (entry.ts).

type Env = NodeJS.ProcessEnv;

const usage =
  "usage: orch mcp --install --transport http --harness claude|codex [--dry-run] [--url <loopback url>] [--name <id>]\n" +
  "       orch mcp --token-helper headers|token\n";

export function runMcpCli(args: string[], env: Env = process.env): number {
  let values;
  try {
    ({ values } = parseArgs({
      args,
      options: {
        install: { type: "boolean" },
        transport: { type: "string" },
        harness: { type: "string" },
        "dry-run": { type: "boolean" },
        url: { type: "string" },
        name: { type: "string" },
        "token-helper": { type: "string" },
      },
    }));
  } catch {
    process.stderr.write(usage);
    return 2;
  }
  if (values["token-helper"] !== undefined) {
    const result = tokenHelper(values["token-helper"]);
    process.stdout.write(result.out);
    process.stderr.write(result.err);
    return result.code;
  }
  if (
    values.install !== true ||
    values.transport !== "http" ||
    values.harness === undefined ||
    !Object.hasOwn(harnesses, values.harness)
  ) {
    process.stderr.write(
      usage + "action: --install registers --transport http only; stdio keeps its registration\n",
    );
    return 2;
  }
  const options: InstallOptions = {
    harness: values.harness,
    env,
    dryRun: values["dry-run"] === true,
  };
  if (values.url !== undefined) options.url = values.url;
  if (values.name !== undefined) options.name = values.name;
  const result = installMcp(options);
  process.stdout.write(result.diff);
  const verb =
    result.status === "changed" && options.dryRun === true ? "would change" : result.status;
  process.stderr.write(
    `${verb}: ${result.path}${result.reason === null ? "" : ` (${result.reason})`}\n`,
  );
  if (result.next !== null && result.status !== "refused") process.stderr.write(result.next + "\n");
  return result.status === "refused" ? 1 : 0;
}
