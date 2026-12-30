import process from "node:process";
import { buffer } from "node:stream/consumers";

import { rpcDispatch, settings } from "./daemon-rpc.ts";
import { dispatch } from "./dispatcher.ts";
import { emitReply, lossyEnvironment } from "./rpc-wire.ts";

export async function nodeRpc(): Promise<number | undefined> {
  if ((await settings()).enabled) return rpcDispatch();
  if (lossyEnvironment()) return dispatch(["--rpc"]);
  const input = await buffer(process.stdin);
  const { executeRpc } = await import("./rpc-executor.ts");
  const { permits } = await import("./rpc-backend.ts");
  const reply = executeRpc(input, null, (command, argv) => permits(command, argv, process.env));
  if (reply === undefined) return dispatch(["--rpc"], input);
  if (reply !== "") emitReply(reply + "\n");
  return process.exitCode === 1 ? 1 : 0;
}
