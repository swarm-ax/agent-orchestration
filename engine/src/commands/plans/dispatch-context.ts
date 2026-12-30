import { pythonRegex } from "../../parity/regex.ts";
import type { Book } from "./completion-receipts.ts";
import type { PreparedSelection } from "./dispatch-selection.ts";
import type { Plan, PlansEnv } from "./plan-file.ts";
import type { itemHost } from "./read-host.ts";
import type { Layout, Row } from "./table.ts";

export type { Edit, PlansEnv } from "./plan-file.ts";
export { shellQuote } from "../../supervision/text.ts";
export { resolve } from "node:path";
export { pythonRegex };
export { cellOf } from "./item-meta.ts";
export { graphRows, project } from "./item-graph.ts";
export { badThreads } from "./item-threads.ts";
export {
  checkSelectionDispatch,
  OWNER_RE,
  type PreparedSelection,
  THREAD_HARNESS,
} from "./dispatch-selection.ts";
export { isClosed, itemsLayout, stateKind, Unsupported } from "./table.ts";
export { runKey } from "../shared/run-id.ts";
export { sameRun } from "../review/resolutions.ts";
export const STEP = pythonRegex(String.raw`^[A-Za-z0-9._:/-]+\Z`);
export type Context = {
  env: PlansEnv;
  host: ReturnType<typeof itemHost>;
  item: string;
  step: string;
  now: string;
  stamp?: string | undefined;
  worker?: string | undefined;
  run?: string | undefined;
  harness?: string | undefined;
  stateOverride?: string | undefined;
  selection?: PreparedSelection | undefined;
};
export type Target = Context & { plan: Plan; layout: Layout; row: Row; book: Book };
