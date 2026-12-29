// `_expand_available` for `exhaust`: an unreadable file is the CLI's own refusal (#618 O1).
import { offeredPairs } from "../../commands-routing/inputs.ts";
import { guarded, handled, type RoutingEnv } from "../../commands-routing/types.ts";
import { deferNow, finish } from "../shared/result.ts";
import { detectHarness } from "./followups-actions.ts";

/** `--available @file` becomes the inline pairs before anything else reads it. */
export function expandAvailable<T extends { vals: Map<string, string> }>(
  args: T,
  env: { cwd: string; assetsPath: string; env: Readonly<Record<string, string | undefined>> },
): T {
  const { vals } = args;
  const raw = vals.get("--available") ?? "";
  if (!raw.startsWith("@")) return args;
  const source = { capabilities: false };
  let pairs: string[] = [];
  const read = guarded(() => {
    const { cwd, assetsPath } = env;
    const routing: RoutingEnv = { cwd, assetsPath, repoRoot: "", env: env.env };
    pairs = offeredPairs(raw, routing, "exhaust", undefined, source);
    return handled(0, []);
  });
  if (read.kind === "defer") deferNow(read.reason);
  if (read.exitCode !== 0) {
    const { exitCode, stdout, stderr } = read;
    finish({ status: "handled", exitCode, stdout, stderr });
  }
  // Python reads a capabilities file as the t3 harness when nothing else names one.
  if (source.capabilities && (detectHarness(env.env) ?? "") === "")
    deferNow("capabilities JSON implies harness");
  vals.set("--available", pairs.join(","));
  return args;
}
