import { runPlan } from "../../commands-plans/entry.ts";
import { pyStrip } from "../../commands-plans/types.ts";
import { opaqueArgument, pyPrintable, utf8Io } from "../../host/text.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { parseFlagsWith, type Spec } from "../shared/argv.ts";
import { deferNow, guarded, handled, type CommandResult } from "../shared/result.ts";
import { closeOptions, requireQuiet, retireDispatches } from "./close-host.ts";
import { quoted } from "./hold.ts";
import { editPlan, locateNamed, type Edit, type Plan, type PlansEnv } from "./plan-file.ts";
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
  lastWins: ["--note", "--outcome", "--now"],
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
  const utc = new Date(date.getTime() - shift);
  if (utc.getUTCFullYear() < 1000 || utc.getUTCFullYear() > 9999)
    return deferNow("--now UTC year out of range");
  return `${utc.toISOString().slice(0, 19)}+00:00`;
}

const list = (ids: readonly string[]): string =>
  ids.slice(0, 3).join(", ") + (ids.length > 3 ? ` (+${ids.length - 3} more)` : "");

function closing(
  env: PlansEnv,
  options: ReturnType<typeof closeOptions>,
  name: string,
  note: string,
  outcome: string,
  stamp: string,
) {
  return (plan: Plan): Edit => {
    const layout = itemsLayout(plan);
    if (layout === undefined || layout.rows.some((row) => !row.wide))
      return { result: handled(1, ["action: repair the Items table before closing this plan"]) };
    requireQuiet(env);
    const items = new Set(layout.rows.map((row) => row.id));
    const retired = retireDispatches(plan.path, items);
    const adviceText =
      retired.pending.length === 0
        ? []
        : [
            `advisory: plan close retired ${retired.pending.length} item(s) with pending dispatch receipts: ${list(retired.pending)}; ` +
              `if work resumes, run orch.py plan reopen ${quoted(name)}, orch.py item ${quoted(name)} ${quoted(retired.pending[0] ?? "")} --state pending, ` +
              `then orch.py item ${quoted(name)} ${quoted(retired.pending[0] ?? "")} --dispatch <new-step>`,
          ];
    if (isClosed(plan))
      return {
        result: handled(0, [...adviceText, "action: none; plan closed"]),
        commit: retired.commit,
      };
    const advice: string[] = [];
    const kindOf = (row: Row): string | undefined => stateKind(row.state, options.folded);
    const open = layout.rows.filter((row) => kindOf(row) !== "done");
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
      const kind = kindOf(row);
      if (kind === "done" && row.owner === "no") continue;
      const changes = new Map([
        ["owner", "no"],
        ["note", [row.note, note].filter(Boolean).join(" | ")],
      ]);
      if (kind !== "done")
        changes.set(
          "state",
          outcome === "dropped" ? "dropped" : (options.prefixes.done?.[0] ?? "done"),
        );
      changed.set(row, changes);
    }
    const lines = render(plan, layout, changed, stamp, note, options);
    return {
      result: handled(0, [...advice, ...adviceText, "action: none; plan closed"]),
      lines,
      commit: retired.commit,
    };
  };
}

/**
 * `orch.py plan close <plan> --note N [--outcome done|dropped] [--now ISO]` on an existing plan
 * file: retires every open row and unsettled dispatch receipt, writes the closure marker and note,
 * and records the rows that stop being blocked. Defers anything the oracle would also read or run:
 * other flags, a forge cache, `swarmready` on PATH, a table that needs new columns or an unblock
 * marker rewrite, or dispatch receipts with shapes outside the plain launch/complete schema.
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
    const options = closeOptions(env);
    if (note === "" || !pyPrintable(note))
      return handled(1, ["action: give --note a single-line closing reason"]);
    const path = locateNamed(env, name);
    if (path === undefined) return runPlan(argv, env);
    try {
      return editPlan(env, path, closing(env, options, name, note, outcome, stamp));
    } catch (error) {
      if (error instanceof Unsupported) return runPlan(argv, env);
      throw error;
    }
  });
}
