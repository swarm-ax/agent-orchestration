import { basename, dirname, resolve } from "node:path";

import { ITEM_ID } from "../commands/plans/item-meta.ts";
import { locateNamed, scanPlan } from "../commands/plans/plan-file.ts";
import { held, itemHolds, parseRequests } from "../commands/plans/records.ts";
import { isClosed, itemsLayout } from "../commands/plans/table.ts";
import { requireNoOwnerDecision } from "./owner-answer.ts";
import type { Early } from "./select-host.ts";
import { deferNow, type RoutingEnv } from "./types.ts";

type Host = Parameters<Early>[0];

// A checkout file takes precedence over a slug. Seal the negative lookup as well as
// the selected file so a newly created shadow cannot redirect a receipt.
function selectedPath(host: Host, env: RoutingEnv, name: string): string {
  const path = locateNamed({ ...env, home: env.env.HOME ?? "" }, name);
  if (path === undefined) deferNow("selection plan path needs Python");
  if (dirname(path) !== host.plansDir) deferNow("selection plan outside the scanned folder");
  const local = resolve(env.cwd, name);
  if (local !== path) {
    if (name.includes("/") || host.journal.readFile(local).kind !== "absent")
      deferNow("selection plan path needs Python");
    const file = name.endsWith(".md") ? name : name + ".md";
    if (basename(path) !== file) deferNow("selection plan path needs Python");
  }
  return path;
}

/** _selection_plan and _selection_owner_answer precede the cap and any receipt lock. */
export function checkSelectionPlan(host: Host, env: RoutingEnv, name: string, ref: string): string {
  const path = selectedPath(host, env, name);
  const snapshot = host.journal.readFile(path);
  if (snapshot.kind !== "file" || snapshot.symlink) deferNow("selection plan path needs Python");
  const file = scanPlan(path);
  if (!snapshot.bytes.equals(file.base.bytes)) deferNow("plan changed");
  const layout = itemsLayout(file);
  if (
    isClosed(file) ||
    layout?.columns.has("id") !== true ||
    layout.rows.some((row) => !row.wide) ||
    layout.rows.filter((row) => row.id === ref).length !== 1
  )
    deferNow("open plan and stable item ID required");
  const receipts = host.journal.readFile(path + ".dispatch.json");
  if (receipts.kind === "file" && !receipts.symlink) parseRequests(receipts.bytes);
  else if (receipts.kind !== "absent") deferNow("selection dispatch receipts need Python");
  requireNoOwnerDecision(host, ref, file);
  const pauses = itemHolds(file, layout);
  // Python also matches the paused siblings' IDs and PR / issue labels.
  if (pauses.size && !ITEM_ID.test(ref)) deferNow("paused plan needs ref matching");
  if (held(pauses, ref)) deferNow("plan item paused");
  if (pauses.size && host.journal.readFile(path.slice(0, -3) + ".threads.json").kind !== "absent")
    deferNow("plan pause may depend on a thread snapshot");
  return path;
}
