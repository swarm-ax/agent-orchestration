import { formatBacklog } from "../backlog/format.ts";
import { loadBacklog } from "../backlog/host.ts";
import { mayColourUsage } from "../commands/shared/help.ts";
import { utf8Output } from "../host/text.ts";
import { shellQuote } from "../supervision/text.ts";
import { flagText, parseFlags, type Flags, type Spec } from "./argv.ts";
import { requireNoSteering } from "./sandbox.ts";
import { deferNow, guarded, handled, type RetroCommandResult, type RetroEnv } from "./types.ts";

const BACKLOG: Spec = {
  command: "backlog",
  valued: {
    "--repo": null,
    "--repo-dir": null,
    "--ledger": null,
    "--plans-dir": null,
    "--assets": null,
    "--now": null,
  },
  switches: ["--full"],
  required: ["--repo"],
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

function reconcile(flags: Flags, repo?: string): string {
  const command = ["orch.py", "board", "--reconcile"];
  if (repo !== undefined) command.push("--forge-repo", repo);
  for (const flag of ["--assets", "--ledger", "--plans-dir", "--now"]) {
    const value = flagText(flags, flag);
    if (value !== undefined) command.push(flag, value);
  }
  return command.map(shellQuote).join(" ");
}

export function runBacklog(argv: readonly string[], env: RetroEnv): RetroCommandResult {
  return guarded(() => {
    requireNoSteering(env.env);
    if (argv.some((arg) => arg === "--plan" || arg.startsWith("--plan=")))
      deferNow("backlog plans need Python");
    if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "-h")) {
      if (mayColourUsage(env.env) || !utf8Output(env.env ?? {})) deferNow("help needs Python");
      return handled(0, help);
    }
    const flags = parseFlags(BACKLOG, argv);
    const backlog = loadBacklog({
      cwd: env.cwd,
      env: env.env ?? {},
      repo: flagText(flags, "--repo") ?? "",
      assets: flagText(flags, "--assets") ?? env.assetsPath,
      repoDir: flagText(flags, "--repo-dir"),
      ledger: flagText(flags, "--ledger"),
      plansDir: flagText(flags, "--plans-dir"),
      now: flagText(flags, "--now"),
    });
    return handled(
      0,
      formatBacklog(backlog, flags.has("--full"), (repo) => reconcile(flags, repo)),
    );
  }, "backlog ranking needs Python");
}
