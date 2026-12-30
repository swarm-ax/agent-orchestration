import { formatBacklog } from "../backlog/format.ts";
import { loadBacklog } from "../backlog/host.ts";
import { mayColourUsage } from "../commands/shared/help.ts";
import { finish } from "../commands/shared/result.ts";
import { printable, pyPrintable, utf8Io } from "../host/text.ts";
import { SKILL_DIR_ENV } from "../skill-dir.ts";
import { shellQuote } from "../supervision/text.ts";
import { flagText, parseFlags, type Flags, type Spec } from "./argv.ts";
import { requireNoSteering } from "./sandbox.ts";
import { deferNow, guarded, handled, type RetroCommandResult, type RetroEnv } from "./types.ts";

const BACKLOG_VALUED = {
  "--repo": null,
  "--repo-dir": null,
  "--plan": null,
  "--ledger": null,
  "--plans-dir": null,
  "--assets": null,
  "--now": null,
} as const;

const BACKLOG_SWITCHES: readonly string[] = ["--full"];

const BACKLOG: Spec = {
  command: "backlog",
  valued: BACKLOG_VALUED,
  switches: BACKLOG_SWITCHES,
  required: ["--repo"],
  lastWins: [...Object.keys(BACKLOG_VALUED), ...BACKLOG_SWITCHES],
};

const help = [
  "usage: orch.py backlog [options]",
  "",
  "options:",
  "  -h, --help       show this help message and exit",
  "  --full           print every detail line and remove the list caps",
  "  --assets ASSETS",
  "  --now NOW",
  "  --repo NAME      (required) repository name or alias",
  "  --repo-dir DIR   repository policy directory",
  "  --plan PLAN      limit candidates to a plan file or slug",
  "  --ledger FILE    use a local decision ledger",
  "  --plans-dir DIR  plan files (default: plans/ next to assets.yaml)",
  "",
  "example: python3 scripts/orch.py backlog --repo my-app --plan roadmap",
];

const sources = ["--assets", "--ledger", "--plans-dir", "--now"];
// Launcher and native build-stamp variables that Python's backlog does not read.
const ALLOWED_STEERING = new Set([
  "GIT_EDITOR",
  "AO_ENGINE",
  "AO_ALLOW_PYTHON",
  "AO_PYTHON_CLI",
  SKILL_DIR_ENV,
  "AO_BUILD_ENGINE_VERSION",
  "AO_BUILD_SOURCE_TREE",
]);

function commandWithFlags(command: string[], flags: Flags, preserve: readonly string[]): string {
  for (const flag of preserve) {
    const value = flagText(flags, flag);
    if (value !== undefined) command.push(flag, value);
  }
  return command.map(shellQuote).join(" ");
}

export function runBacklog(argv: readonly string[], env: RetroEnv): RetroCommandResult {
  return guarded(() => {
    requireNoSteering(env.env, ALLOWED_STEERING);
    const locale = env.env ?? {};
    utf8Io(locale);
    if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "-h")) {
      if (mayColourUsage(env.env)) deferNow("help needs Python");
      return handled(0, help);
    }
    const flags = parseFlags(BACKLOG, argv, (value, name) => {
      if (
        (name !== "--plan" && name !== "--plans-dir") ||
        value === "" ||
        value.startsWith(" ") ||
        value.endsWith(" ") ||
        !pyPrintable(value)
      )
        return false;
      printable(value, locale);
      return true;
    });
    const repo = flagText(flags, "--repo") ?? "";
    const query = {
      cwd: env.cwd,
      env: locale,
      repo,
      assets: flagText(flags, "--assets") ?? env.assetsPath,
      repoDir: flagText(flags, "--repo-dir"),
      ledger: flagText(flags, "--ledger"),
      plansDir: flagText(flags, "--plans-dir"),
      plan: flagText(flags, "--plan"),
      now: flagText(flags, "--now"),
    };
    const backlog = loadBacklog(query, (error, enabled) => {
      if (!enabled)
        finish(
          handled(1, [
            "note: unable to read backlog evidence; check access to the assets, plans and ledger",
            "action: none",
          ]),
        );
      const retry = commandWithFlags(["orch.py", "backlog", "--repo", repo], flags, [
        "--repo-dir",
        "--plan",
        ...sources,
      ]);
      finish(
        handled(1, [`action: restore access to plan ${shellQuote(error.message)}; rerun ${retry}`]),
      );
    });
    const result = handled(
      0,
      formatBacklog(backlog, flags.has("--full"), (forge) =>
        commandWithFlags(
          [
            "orch.py",
            "board",
            "--reconcile",
            ...(forge === undefined ? [] : ["--forge-repo", forge]),
          ],
          flags,
          sources,
        ),
      ),
    );
    if (result.status === "handled") printable(result.stdout, locale);
    return result;
  }, "backlog ranking needs Python");
}
