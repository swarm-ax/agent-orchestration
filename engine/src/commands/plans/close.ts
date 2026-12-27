import { dirname, isAbsolute, join, resolve } from "node:path";

import { runPlan } from "../../commands-plans/entry.ts";
import { absent, pyStrip } from "../../commands-plans/types.ts";
import { opaqueArgument, pyPrintable, utf8Io } from "../../host/text.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { parseFlagsWith, type Spec } from "../shared/argv.ts";
import { deferNow, guarded, handled, type CommandResult } from "../shared/result.ts";
import { quoted } from "./hold.ts";
import {
  editPlan,
  locate,
  requireSandbox,
  type Edit,
  type Plan,
  type PlansEnv,
} from "./plan-file.ts";
import {
  isClosed,
  itemsLayout,
  render,
  stateKind,
  Unsupported,
  type Changes,
  type Row,
} from "./table.ts";

const SAFE = pythonRegex(String.raw`^[\x21-\x7e]+\Z`);
const SPEC: Spec = {
  command: "plan",
  valued: { "--note": null, "--outcome": ["done", "dropped"], "--now": null },
  switches: [],
  required: [],
};
const NOW = pythonRegex(
  String.raw`^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)(?:Z|([+-])(\d\d):(\d\d))\Z`,
);

const num = (text: string | undefined): number => Number(text ?? 0);

/** The calendar time of a `--now`, or nothing when a field overflows (February 30th, hour 24, year < 1000; an overflowing day always moves the month). */
function exactTime(found: RegExpExecArray): Date | undefined {
  const [year, month, day] = [num(found[1]), num(found[2]), num(found[3])];
  const [hour, minute, second] = [num(found[4]), num(found[5]), num(found[6])];
  const date = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  const exact =
    year >= 1000 &&
    date.getUTCMonth() + 1 === month &&
    date.getUTCHours() === hour &&
    date.getUTCMinutes() === minute &&
    date.getUTCSeconds() === second;
  return exact ? date : undefined;
}

/**
 * The UTC second the plan is stamped with, as `now.astimezone(utc).isoformat(timespec="seconds")`.
 * Only an explicit offset is read (a naive `--now` takes the local zone) and an unreadable one
 * defers, since the oracle then falls back to its clock. The result never depends on `TZ`.
 */
function stampOf(text: string | true | undefined): string {
  if (text === undefined) return `${new Date().toISOString().slice(0, 19)}+00:00`;
  const found = typeof text === "string" ? NOW.exec(text) : null;
  if (found === null) return deferNow("--now needs the oracle");
  const date = exactTime(found);
  const [hours, minutes] = [num(found[8]), num(found[9])];
  if (date === undefined || hours > 23 || minutes > 59)
    return deferNow("--now is not a valid time");
  const shift = (found[7] === "-" ? -1 : 1) * (hours * 60 + minutes) * 60_000;
  return `${new Date(date.getTime() - shift).toISOString().slice(0, 19)}+00:00`;
}

/** What the oracle would also read or run around a close: receipts, the forge cache, an evidence store. */
function requireQuiet(env: PlansEnv, plan: Plan): void {
  const cache = join(dirname(resolve(env.cwd, env.assetsPath)), ".forge-states.json");
  if (!absent(`${plan.path}.dispatch.json`) || !absent(cache))
    deferNow("dispatch receipts or the forge cache present");
  const dirs = (env.env.PATH ?? "").split(":");
  if (dirs.some((dir) => !isAbsolute(dir) || !absent(join(dir, "swarmready"))))
    deferNow("an evidence store may be on PATH");
}

const list = (ids: readonly string[]): string =>
  ids.slice(0, 3).join(", ") + (ids.length > 3 ? ` (+${ids.length - 3} more)` : "");

function closing(env: PlansEnv, name: string, note: string, outcome: string, stamp: string) {
  return (plan: Plan): Edit => {
    const layout = itemsLayout(plan);
    if (layout === undefined || layout.rows.some((row) => !row.wide))
      return { result: handled(1, ["action: repair the Items table before closing this plan"]) };
    requireQuiet(env, plan);
    if (isClosed(plan)) return { result: handled(0, ["action: none; plan closed"]) };
    const advice: string[] = [];
    const open = layout.rows.filter((row) => stateKind(row.state) !== "done");
    if (open.length > 0 && outcome !== "dropped") {
      const first = quoted(open[0]?.id ?? "");
      advice.push(
        `advisory: plan close marked ${open.length} non-done item(s) done: ${list(open.map((row) => row.id))}; ` +
          `undo with orch.py plan reopen ${quoted(name)}, then orch.py item ${quoted(name)} ${first} --state pending, ` +
          "or pass --outcome dropped to drop them",
      );
    }
    const changed = new Map<Row, Changes>();
    for (const row of layout.rows) {
      const kind = stateKind(row.state);
      if (kind === "done" && row.owner === "no") continue;
      const changes = new Map([
        ["owner", "no"],
        ["note", [row.note, note].filter(Boolean).join(" | ")],
      ]);
      if (kind !== "done") changes.set("state", outcome === "dropped" ? "dropped" : "done");
      changed.set(row, changes);
    }
    const lines = render(plan, layout, changed, stamp, note);
    return { result: handled(0, [...advice, "action: none; plan closed"]), lines };
  };
}

/**
 * `orch.py plan close <plan> --note N [--outcome done|dropped] [--now ISO]` on an existing plan
 * file: retires every open row, writes the closure marker and note, and records the rows that stop
 * being blocked. Defers anything the oracle would also read or run: other flags, dispatch receipts,
 * a forge cache, `swarmready` on PATH, a table that needs new columns or an unblock marker rewrite.
 */
export function runPlansClose(argv: readonly string[], env: PlansEnv): CommandResult {
  return guarded(() => {
    const [, name, ...rest] = argv;
    if (name === undefined || name.startsWith("-") || !SAFE.test(name)) return runPlan(argv, env);
    utf8Io(env.env);
    const flags = parseFlagsWith(
      {
        token: (token) => opaqueArgument(token, env.env),
        value: (value) => {
          opaqueArgument(value, env.env);
          return true;
        },
      },
      SPEC,
      rest,
    );
    const note = pyStrip(String(flags.get("--note") ?? ""));
    const outcome = String(flags.get("--outcome") ?? "done");
    const stamp = stampOf(flags.get("--now"));
    requireSandbox(env, true);
    if (note === "" || !pyPrintable(note))
      return handled(1, ["action: give --note a single-line closing reason"]);
    const path = locate(env, name);
    if (path === undefined) return runPlan(argv, env);
    try {
      return editPlan(env, path, closing(env, name, note, outcome, stamp));
    } catch (error) {
      if (error instanceof Unsupported) return runPlan(argv, env);
      throw error;
    }
  });
}
