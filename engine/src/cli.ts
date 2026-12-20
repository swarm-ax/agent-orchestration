import process from "node:process";
import { parseArgs } from "node:util";

import { main } from "./main.ts";

async function nodeMain(): Promise<number | undefined> {
  if (process.platform === "win32") return main();
  const [command, ...args] = process.argv.slice(2);
  if (
    command === "ctx" ||
    command === "schema" ||
    (command === "plan" &&
      (args[0] === "capsule" ||
        args[0] === "compact" ||
        args[0] === "lookup" ||
        args[0] === "ready" ||
        args[0] === "sync"))
  ) {
    const { runCtxCli } = await import("./ctx-cli.ts");
    return runCtxCli(command, args);
  }
  if (command === "reviewers") {
    const { runReviewers } = await import("./tools-cli-reviewers.ts");
    return runReviewers(args);
  }
  if (command === "rule" || command === "review-pack" || command === "pipe") {
    const { runToolsCli } = await import("./tools-cli.ts");
    return runToolsCli(command, args);
  }
  if (command === "daemon") {
    if (process.env.AO_NO_DAEMON === "1") return 0;
    try {
      const { daemon } = await import("./daemon.ts");
      const { values } = parseArgs({
        args,
        options: {
          foreground: { type: "boolean" },
          "idle-seconds": { type: "string" },
          "http-port": { type: "string" },
        },
      });
      if (values.foreground !== true)
        throw new Error(
          "action: background mode arrives with automatic spawn; run daemon --foreground",
        );
      return await daemon(values["idle-seconds"], values["http-port"]);
    } catch (error) {
      const message = String(error instanceof Error ? error.message : error)
        .replaceAll("\r", " ")
        .replaceAll("\n", " ");
      console.error(
        message.includes("action:")
          ? message
          : message +
              "; action: retry daemon --foreground with a writable private XDG_RUNTIME_DIR and python3 on PATH",
      );
      return 1;
    }
  }
  return main();
}

process.exitCode = await nodeMain();
