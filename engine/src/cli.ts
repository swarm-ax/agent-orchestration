import process from "node:process";
import { parseArgs } from "node:util";

import { runRoute } from "./cli-routes.ts";
import { main } from "./main.ts";

const planCommands = new Set(["capsule", "compact", "lookup", "ready", "sync"]);

async function landHelp(command: string | undefined, args: string[]): Promise<number | undefined> {
  if (command === "land-check" && args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
    const { landCheckCmd } = await import("./commands/landing/node-compositor.ts");
    const result = landCheckCmd(args, { cwd: process.cwd(), env: process.env });
    if (result.status === "handled") {
      process.stdout.write(result.stdout);
      process.stderr.write(result.stderr);
      return result.exitCode;
    }
  }
  return runRoute(command, args);
}

async function nodeMain(): Promise<number | undefined> {
  if (process.platform === "win32") return main();
  const [command, ...args] = process.argv.slice(2);
  if (
    command === "ctx" ||
    command === "schema" ||
    (command === "plan" && planCommands.has(args[0] ?? ""))
  ) {
    const { runCtxCli } = await import("./ctx-cli.ts");
    return runCtxCli(command, args);
  }
  const routed = await landHelp(command, args);
  if (routed !== undefined) return routed;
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
  if (process.argv.length === 2 && process.env.AO_INTERNAL_STREAM === "plan-catalog") {
    const { planCatalogStream } = await import("./ctx-cli-plan.ts");
    console.log(await planCatalogStream());
    return 0;
  }
  return main(async (argv, selectCapture) =>
    (await import("./slice-router/wire-node.ts")).runNodePorted(argv, { selectCapture }),
  );
}

async function start(): Promise<number | undefined> {
  if (
    process.platform !== "win32" &&
    process.argv[2] === "--rpc" &&
    process.argv.length === 3 &&
    process.env.AO_ENGINE === "ts"
  ) {
    const { rpcDispatch } = await import("./daemon-rpc.ts");
    const { executeRpc } = await import("./rpc-executor.ts");
    const { pythonBridge, unavailable } = await import("./rpc-backend.ts");
    const { emitReply } = await import("./rpc-wire.ts");
    return rpcDispatch(false, (input) => {
      const reply = executeRpc(input);
      if (reply !== undefined) {
        emitReply(reply === "" ? "" : reply + "\n");
        return process.exitCode === 1 ? 1 : 0;
      }
      if (pythonBridge()) return undefined;
      console.error(unavailable);
      return 1;
    });
  }
  return nodeMain();
}

process.exitCode =
  process.argv[2] === "--rpc-worker" &&
  (process.argv.length === 3 || (process.argv.length === 4 && process.argv[3] === "--cli"))
    ? await (await import("./rpc-worker.ts")).rpcWorker()
    : await start();
