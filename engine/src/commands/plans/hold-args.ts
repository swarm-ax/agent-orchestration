import { pyRepr } from "../../core/entry.ts";
import { opaqueArgument } from "../../host/text.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { skillFile } from "../../skill-dir.ts";
import { usageError, parseFlagsWith, type Flags, type Rules, type Spec } from "../shared/argv.ts";
import { finish, handled } from "../shared/result.ts";
import { jsonPage } from "./item-meta.ts";
import type { PlansEnv } from "./plan-file.ts";
import { planPathRules } from "./plan-options.ts";

export const holdRules = (env: PlansEnv): Rules => ({
  token: (token) => opaqueArgument(token, env.env),
  value: (value) => {
    opaqueArgument(value, env.env);
    return true;
  },
});
const SHELL_SAFE = pythonRegex(String.raw`^[A-Za-z0-9_@%+=:,./-]+\Z`);

const spec = (command: string, names: string[]): Spec => ({
  command,
  valued: Object.fromEntries(names.map((name) => [name, null])),
  switches: ["--full"],
  required: [],
  lastWins: [...names, "--full"],
});

/** `shlex.quote`, for the `--plans-dir` value the oracle echoes. */
export const quoted = (text: string): string =>
  SHELL_SAFE.test(text) ? text : `'${text.replaceAll("'", `'"'"'`)}'`;

export function invalidPause(path: string, json = false): never {
  const warning = `error: cannot check owner pause scope in ${pyRepr(path)}`;
  const action = `\${EDITOR:-vi} ${quoted(path)}`;
  return finish(
    handled(1, json ? [jsonPage(false, action, "{}", [warning])] : [warning, `action: ${action}`]),
  );
}

function argumentError(command: string, problem: string): never {
  const cli = quoted(skillFile("scripts/orch.py"));
  finish(
    handled(2, [], usageError(command, "", problem + `\naction: python3 ${cli} ${command} --help`)),
  );
}

export function holdArgs(
  command: "pause" | "resume",
  argv: readonly string[],
  env: PlansEnv,
): {
  name: string;
  reason: string;
  item: string | undefined;
  ref: string | undefined;
  flags: Flags;
} {
  const names = [
    "--plan",
    "--item",
    "--ref",
    "--assets",
    "--plans-dir",
    "--now",
    ...(command === "pause" ? ["--reason"] : []),
  ];
  const flags = parseFlagsWith(planPathRules(holdRules(env)), spec(command, names), argv);
  const name = flags.get("--plan");
  const reason = flags.get("--reason");
  const item = flags.get("--item");
  const ref = flags.get("--ref");
  if (typeof item === "string" && typeof ref === "string") {
    const first = [...flags.keys()].find((key) => key === "--item" || key === "--ref");
    const second = first === "--item" ? "--ref" : "--item";
    argumentError(command, `argument ${second}: not allowed with argument ${first}`);
  }
  if (typeof name !== "string" || (command === "pause") !== (typeof reason === "string"))
    argumentError(
      command,
      "the following arguments are required: " +
        names
          .filter((key) => (key === "--plan" || key === "--reason") && !flags.has(key))
          .join(", "),
    );
  return {
    flags,
    name,
    reason: String(reason ?? ""),
    item: typeof item === "string" ? item : undefined,
    ref: typeof ref === "string" ? ref : undefined,
  };
}
