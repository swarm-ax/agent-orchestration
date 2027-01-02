import { selectDiscoveryOutcome } from "./bridge-discovery.ts";
import type { PrefixedSelect } from "./wire.ts";

/** Shared prefixed `select` short-ref hold hook injected by `wire-node.ts` and `wire-native.ts`. */
export const prefixedSelect: PrefixedSelect = async ({
  original,
  prefix,
  argv,
  ctx,
  env,
  read,
  allowPython,
}) => {
  const { holdPrefixedSelect } = await import("./slice-a.ts");
  const discovery =
    ctx.route.selectCapture?.bridged === true
      ? () => "supply" as const
      : allowPython
        ? () => selectDiscoveryOutcome(original, { env, cwd: ctx.cwd, read })
        : undefined;
  return holdPrefixedSelect(prefix, argv, ctx, discovery);
};
