// `_board_conversations` of `board_cmd` when there is nothing to recover.
import { join } from "node:path";

import { pythonRegex } from "../../parity/regex.ts";
import { deferNow } from "../selection/types.ts";
import { seconds } from "./board-plans.ts";
import { isMap, own } from "./listing.ts";
import { readJson } from "./read.ts";
import { absent } from "./sandbox.ts";
import { STATE } from "./state.ts";

const OFFSET = pythonRegex(String.raw`(?:Z|[+-][0-9]{2}:[0-9]{2})\Z`);

/** `_board_conversations` when there is nothing to recover. */
export function noAlerts(pdir: string): void {
  const path = join(pdir, STATE);
  if (absent(path)) return;
  const state = readJson(path);
  const alerts = isMap(state) ? own(state, "alerts") : undefined;
  const at = isMap(state) ? own(state, "observed_at") : undefined;
  if (
    !Array.isArray(alerts) ||
    alerts.length > 0 ||
    typeof at !== "string" ||
    !OFFSET.test(at) ||
    seconds(at) === undefined
  )
    deferNow("conversation recovery needs Python");
}
