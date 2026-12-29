// The one existing snapshot the single tick (`tick-single.ts`) reads, and its two neighbours.
import { realpathSync } from "node:fs";
import { resolve } from "node:path";

import { plainName } from "../plans/plan-file.ts";
import { deferNow } from "../selection/types.ts";
import { pathArg, type Parsed } from "./args.ts";
import { absent, type BoardEnv } from "./sandbox.ts";
import { PLAIN } from "./tick-single-inputs.ts";

const SUFFIX = ".threads.json";

/** The one existing snapshot this port reads, its plan and its still absent state. */
export function targets(
  env: BoardEnv,
  parsed: Parsed,
): { path: string; plan: string; state: string } {
  const name = pathArg(parsed.positionals[0] ?? "");
  if (
    [...parsed.flags.keys()].some(
      (flag) => !["--managed", "--now", "--assets", "--repo"].includes(flag),
    )
  )
    deferNow("snapshot or plan present");
  const path = resolve(env.cwd, name);
  const stem = path.slice(0, -SUFFIX.length);
  if (!plainName(name) || !path.endsWith(SUFFIX) || !PLAIN.test(path) || absent(path))
    deferNow("snapshot or plan present");
  if (realpathSync(path) !== path) deferNow("a linked snapshot needs Python");
  const plan = stem + ".md";
  const state = stem + ".tick.json";
  if (!absent(state)) deferNow("an earlier tick state needs Python");
  if (absent(plan)) deferNow("a snapshot without a plan needs Python");
  return { path, plan, state };
}
