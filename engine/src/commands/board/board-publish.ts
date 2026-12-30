// `--publish FILE` for `orch.py board`: refuses protected plan-state paths and writes Python's
// `_board_json` payload atomically (mode 0600, 1-space indent, trailing newline).
import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";

import { pyRepr } from "../../core/entry.ts";
import { shown } from "../../supervision/text.ts";
import { handled, type SelectionResult } from "../selection/types.ts";
import { reviewAdvisories } from "./board-advisories.ts";
import { boardItem } from "./board-json.ts";
import type { BoardProjection } from "./board-view.ts";
import { writeAtomicText } from "./owner-lock.ts";
import { safePath, type BoardEnv } from "./sandbox.ts";

const LOCK_SIDECARS = ["", "-journal", "-wal", "-shm"] as const;
const LOCK_BASES = [
  ".tick.json.lock.sqlite",
  ".items.lock.sqlite",
  ".board-nudges.json.lock.sqlite",
  ".skill-versions.json.lock.sqlite",
] as const;

const PROTECTED_SUFFIXES: readonly string[] = [
  ".md",
  ".threads.json",
  ".tick.json",
  ".catalog.sqlite",
  ".catalog.sqlite-wal",
  ".catalog.sqlite-shm",
  ...LOCK_BASES.flatMap((name) => LOCK_SIDECARS.map((suffix) => name + suffix)),
  ".dispatch.json",
  ".board-nudges.json",
  ".board-nudges.json.lock",
  ".skill-versions.json",
  ".skill-versions.json.lock",
];

const FORGE_CACHE_NAMES = new Set<string>([
  ".forge-states.json",
  ".forge-states.json.lock",
  ...LOCK_SIDECARS.map((suffix) => ".forge-states.json.lock.sqlite" + suffix),
]);

function realPath(input: string): string {
  try {
    return realpathSync(input);
  } catch {
    // Follow dangling or chained symlinks component-by-component like Python's os.path.realpath.
  }
  let current: string = sep;
  const parts = resolve(input).split(sep).filter(Boolean);
  let hops = 0;
  while (parts.length > 0 && hops < 64) {
    const part = parts.shift();
    if (part === undefined || part === ".") continue;
    if (part === "..") {
      current = dirname(current);
      continue;
    }
    const next = join(current, part);
    let linkTarget: string | undefined;
    try {
      if (lstatSync(next).isSymbolicLink()) {
        hops += 1;
        linkTarget = readlinkSync(next);
      }
    } catch {
      current = next;
      continue;
    }
    if (linkTarget === undefined) {
      current = next;
      continue;
    }
    if (linkTarget.startsWith(sep)) current = sep;
    parts.unshift(...linkTarget.split(sep).filter(Boolean));
  }
  return parts.length === 0 ? current : join(current, ...parts);
}

function isProtectedPublishTarget(target: string, pdir: string): boolean {
  const realPdir = realPath(pdir);
  const local = join(realPath(dirname(target)), basename(target));
  const candidates = [local, realPath(target)];
  return candidates.some(
    (path) =>
      (dirname(path) === realPdir && PROTECTED_SUFFIXES.some((suffix) => path.endsWith(suffix))) ||
      FORGE_CACHE_NAMES.has(basename(path)),
  );
}

function isIntegerToken(text: string): boolean {
  const start = text.startsWith("-") ? 1 : 0;
  if (start === text.length) return false;
  for (let i = start; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 48 || code > 57) return false;
  }
  return true;
}

function formatPublishJson(data: Record<string, unknown>): string {
  // Python emits integral `age_hours` floats with `.0`.
  const key = '"age_hours": ';
  return (
    JSON.stringify(data, null, 1)
      .split("\n")
      .map((line) => {
        if (!line.trimStart().startsWith(key)) return line;
        const comma = line.endsWith(",") ? "," : "";
        const value = line.slice(line.indexOf(key) + key.length, comma ? -1 : undefined);
        return isIntegerToken(value)
          ? line.slice(0, line.length - comma.length) + ".0" + comma
          : line;
      })
      .join("\n") + "\n"
  );
}

export function publishError(publish: string): SelectionResult {
  return handled(1, [
    `error: 1 problem(s); action: restore plan access and pass a writable board --publish file (got ${pyRepr(shown(publish, 120))})`,
  ]);
}

type PublishOutcome = SelectionResult | { readonly notes: readonly string[] };

export function publishBoard(
  env: BoardEnv,
  publish: string,
  pdir: string,
  language: string,
  assetsFlag: string | undefined,
  projection: BoardProjection,
  beforeWrite?: () => SelectionResult | undefined,
  afterWrite?: () => SelectionResult | undefined,
): PublishOutcome {
  const {
    views,
    skipped,
    needsOwner,
    asked,
    close,
    decision,
    advisory,
    backlog,
    stalledConversations,
    lagIdsByPlan,
    incompletePlans,
    nudgeByPlan,
    extraNotes,
  } = projection;
  // Build the payload outside the filesystem try/catch so Deferral propagates instead of becoming rc=1.
  const reviewNotes = views.length === 0 ? [] : reviewAdvisories(env, assetsFlag);
  const notes = [
    ...(extraNotes ?? []),
    ...(advisory === undefined ? [] : [advisory]),
    ...reviewNotes,
  ];
  const data: Record<string, unknown> = {
    plans_dir: safePath(env, pdir),
    skipped,
    unreadable: [],
    needs_owner: needsOwner,
    stale_plans: views.filter((view) => view.stale).map((view) => view.plan.slug),
    language,
    decision,
    notes,
    plans: views.map((view) => ({
      plan: view.plan.slug,
      has_items: view.plan.rows !== undefined,
      last_updated_at:
        new Date(Math.floor(view.plan.mtime) * 1000).toISOString().slice(0, 19) + "+00:00",
      age_hours: view.age,
      stale: view.stale,
      lag_count: lagIdsByPlan?.get(view.plan.slug)?.size ?? 0,
      owning_thread: view.plan.owner,
      forge_incomplete: incompletePlans?.has(view.plan.slug) ?? false,
      nudge: nudgeByPlan?.get(view.plan.slug) ?? null,
      ...(view.plan.holds.length === 0 ? {} : { holds: view.plan.holds }),
      items: view.rows.map((row) => boardItem(view, row, asked.get(row))),
      threads: [],
    })),
    stalled_conversations: stalledConversations ?? [],
    ...(backlog.length === 0 ? {} : { backlog }),
    ...(close.length === 0 ? {} : { close_due: close }),
  };
  const payload = formatPublishJson(data);
  const target = resolve(env.cwd, publish);
  const stop = beforeWrite?.();
  if (stop !== undefined) return stop;
  try {
    if (isProtectedPublishTarget(target, pdir)) throw new Error("target overlaps plan state");
  } catch {
    return publishError(publish);
  }
  try {
    writeAtomicText(target, payload);
  } catch {
    return publishError(publish);
  }
  const after = afterWrite?.();
  if (after !== undefined) return after;
  return { notes: reviewNotes };
}
