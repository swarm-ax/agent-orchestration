// `_expand_available` for `exhaust`: an unreadable file is the CLI's own refusal (#618 O1).
import { offeredPairs } from "../../commands-routing/inputs.ts";
import { guarded, handled, type RoutingEnv } from "../../commands-routing/types.ts";
import { deferNow, finish } from "../shared/result.ts";

/** `--available @file` becomes the inline pairs before anything else reads it. */
export function expandAvailable(
  vals: Map<string, string>,
  env: { cwd: string; assetsPath: string; env: Readonly<Record<string, string | undefined>> },
): boolean {
  const raw = vals.get("--available") ?? "";
  if (!raw.startsWith("@")) return false;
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
  vals.set("--available", pairs.join(","));
  return source.capabilities;
}
