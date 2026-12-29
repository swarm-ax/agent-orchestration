import { basename, dirname, resolve } from "node:path";

import { ITEM_ID } from "../commands/plans/item-meta.ts";
import { locateNamed, scanPlan, type Plan } from "../commands/plans/plan-file.ts";
import { itemsLayout, type Layout } from "../commands/plans/table.ts";
import { rstrip } from "../core/yaml.ts";
import { pythonRegex } from "../parity/regex.ts";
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

const thread = pythonRegex(String.raw`^[A-Za-z0-9._:%/-]+\Z`);
const tag = pythonRegex(String.raw`^"([A-Za-z0-9._:%/-]+)": "([a-z0-9][a-z0-9._-]*)"\Z`);
const session = pythonRegex(String.raw`^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\Z`);
const issue = pythonRegex(String.raw`^(?:#[1-9][0-9]*|-)?\Z`);

// _item_changes and _update_thread_harnesses write distinct IDs and a flat,
// possibly partial map. Match their separators literally. Never decode arbitrary JSON.
function writerThreads(value: string, tags: string): boolean {
  const ids = value ? value.split(", ") : [];
  const available = new Set(ids);
  if (available.size !== ids.length || !ids.every((id) => thread.test(id))) return false;
  if (!tags) return true;
  if (!tags.startsWith("{") || !tags.endsWith("}")) return false;
  for (const pair of tags.slice(1, -1).split(", ")) {
    const match = tag.exec(pair);
    if (match === null) return false;
    const id = match[1];
    if (id === undefined || !available.delete(id) || (match[2] === "codex" && !session.test(id)))
      return false;
  }
  return true;
}

const plain = new Set(["id", "item", "what", "state", "needs owner", "note", "updated"]);
const empty = new Set(["after", "decisions", "rejected decisions", "asked at", "failure class"]);

function supportedCells(layout: Layout): boolean {
  const head = layout.head.map((name) => name.toLowerCase());
  const keys = head.map((key) => (key === "threads" ? "thread" : key));
  if (new Set(keys).size !== keys.length) return false;
  for (const row of layout.rows) {
    if (!row.wide || !ITEM_ID.test(row.id)) return false;
    const cell = (key: string) => row.cells[keys.indexOf(key)] ?? "";
    if (!writerThreads(cell("thread"), cell("thread harnesses"))) return false;
    for (const key of keys) {
      if (plain.has(key) || key === "thread" || key === "thread harnesses") continue;
      if (key === "pr / issue" && issue.test(cell(key))) continue;
      if (empty.has(key) && !cell(key)) continue;
      return false;
    }
  }
  return true;
}

const UNBLOCKED = pythonRegex(String.raw`^<!-- orch:unblocked (.+) -->\Z`);

// Python's select only reads orch:closed and orch:paused inside Current state.
// orch:unblocked is ignored by select; closed, paused, unknown, or malformed markers defer.
function hasUnsupportedMetadata(file: Plan): boolean {
  if (file.span === undefined) return false;
  for (let index = file.span[0] + 1; index < file.span[1]; index++) {
    const raw = file.plain[index] ?? "";
    if (!raw.includes("<!-- orch:")) continue;
    const line = rstrip(raw);
    if (!UNBLOCKED.test(line) || line.includes("<!-- orch:", 1)) return true;
  }
  return false;
}

/** _selection_plan and _selection_owner_answer precede the cap and any receipt lock. */
export function checkSelectionPlan(
  host: Host,
  env: RoutingEnv,
  owner: import("./owner-result.ts").OwnerOutput,
  name: string,
  ref: string,
  single = false,
): void {
  if (!ITEM_ID.test(ref)) deferNow("selection plan requires a plain item ID");
  const path = selectedPath(host, env, name);
  const snapshot = host.journal.readFile(path);
  if (
    !path.endsWith(".md") ||
    snapshot.kind !== "file" ||
    snapshot.symlink ||
    (snapshot.bytes[0] === 0xef && snapshot.bytes[1] === 0xbb && snapshot.bytes[2] === 0xbf)
  )
    deferNow("selection plan path needs Python");
  let file: Plan;
  try {
    file = scanPlan(path);
  } catch {
    return deferNow("selection plan path needs Python");
  }
  if (!snapshot.bytes.equals(file.base.bytes)) deferNow("plan changed");
  if (hasUnsupportedMetadata(file)) deferNow("selection plan contains orchestration metadata");
  const layout = itemsLayout(file);
  if (
    layout?.columns.has("id") !== true ||
    layout.rows.filter((row) => row.id === ref).length !== 1
  )
    deferNow("open plan and stable item ID required");
  if (single && layout.rows.length !== 1) deferNow("plan may list independent items");
  if (!supportedCells(layout)) deferNow("selection plan cells need Python");
  for (const sidecar of [path + ".dispatch.json", path.slice(0, -3) + ".threads.json"]) {
    if (host.journal.readFile(sidecar).kind !== "absent")
      deferNow("selection plan sidecar needs Python");
  }
  requireNoOwnerDecision(host, owner, ref, file);
}

export { requireNoOwnerDecision };
