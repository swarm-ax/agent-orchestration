import { basename } from "node:path";

import { resolveAnswer, type Answer, type DecisionRow } from "../commands/board/board-decisions.ts";
import { byCodePoint } from "../commands/landing/forge/py-value.ts";
import { orchCommand } from "../commands/shared/orch-command.ts";
import { PLAN_LINE_MAX, shown, width } from "../supervision/text.ts";
import { text, type Flags } from "./argv.ts";
import { action, deferNow, finish, handled, type RoutingEnv } from "./types.ts";

export type OwnerOutput = {
  note: string;
  command: (path: string, id: string, answer: Answer) => string;
};

// selectEnvironment creates a fresh key for each invocation, shared by retries.
const outputs = new WeakMap<RoutingEnv, OwnerOutput>();
export const outputFor = (env: RoutingEnv): OwnerOutput | undefined => outputs.get(env);

export function ownerOutput(env: RoutingEnv, flags: Flags, harness: () => string): OwnerOutput {
  const output: OwnerOutput = {
    note: "",
    command(path, id, answer) {
      const target = [path, id, answer.text];
      const reuse = ["--reuse", answer.key];
      for (const name of ["--assets", "--plans-dir", "--repo"])
        if (flags.has(name)) reuse.push(name, text(flags, name));
      const words = answer.text.startsWith("-")
        ? [...reuse, "--", ...target]
        : [...target, ...reuse];
      const line = "apply: " + orchCommand(harness() || undefined, ["decide", ...words]);
      return !flags.has("--full") && width(line) > PLAN_LINE_MAX
        ? "apply: rerun with --full for the decide command"
        : line;
    },
  };
  outputs.set(env, output);
  return output;
}

export type Entry = DecisionRow & {
  path: string;
  keys: Set<string>;
  asks: boolean;
};

export function planOrder(a: string, b: string): number {
  return byCodePoint(a.slice(0, -3), b.slice(0, -3));
}

function keyOrder(a: string, b: string): number {
  const left = a.lastIndexOf("#");
  const right = b.lastIndexOf("#");
  return (
    byCodePoint(a.slice(0, left), b.slice(0, right)) ||
    Number(a.slice(left + 1)) - Number(b.slice(right + 1))
  );
}

export function answerOwner(
  output: OwnerOutput,
  target: Entry,
  rows: Entry[],
  verify: () => boolean,
): void {
  const matches = new Set<Entry>();
  for (const key of [...target.keys].sort(keyOrder))
    for (const row of rows) if (row !== target && row.keys.has(key)) matches.add(row);
  const peers = [...matches];
  const project = ({ id, asked, decision, decisions, rejected }: Entry): DecisionRow => ({
    id,
    asked,
    decision,
    decisions,
    rejected,
  });
  const { answer, earlier, source } = resolveAnswer(project(target), peers.map(project));
  if (!answer) {
    if (earlier !== undefined) output.note = `note: earlier decision ${earlier} may apply\n`;
    return;
  }
  const from = [target, ...peers][source ?? 0] ?? deferNow("owner decision changed");
  if (!verify()) deferNow("owner decision changed");
  finish(
    handled(0, [
      `owner answer: ${shown(answer.text, 135)} (${shown(basename(from.path), 60)}/${shown(from.id, 40)})`,
      output.command(target.path, target.id, answer),
      action("reuse decision above, then rerun select"),
    ]),
  );
}
