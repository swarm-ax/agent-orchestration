import { shellQuote } from "../commands-dispatch/pycompat.ts";
import { skillFile } from "../skill-dir.ts";

// Syntax needed when validating a corrected example includes options whose effects still defer.
export const EXAMPLE_SWITCHES = ["--full", "--ui", "--fail-on-low"];
export const EXAMPLE_CHOICES: Readonly<Record<string, readonly string[]>> = {
  "--below-tier": ["stage", "wait", "proceed"],
  "--fallback": ["proceed", "defer", "ask"],
};

export type CommandOptions = {
  ordered: readonly string[];
  visible: readonly string[];
  paths: readonly string[];
  /** Valued flags parsed like argparse whose effect the handler leaves to Python. */
  unhandled: Readonly<Record<string, null>>;
};

const words = (text: string): readonly string[] => text.split(" ");

// Exact option registration order, visibility, and path options from `orch_cli.build_parser`.
export const COMMAND_OPTIONS: Readonly<Record<string, CommandOptions>> = {
  select: {
    ordered: words(
      "--help --full --assets --now --catalog --surface-rule --base --head --final-review --repo-dir --run-id --rubric --repo --plan --plans-dir --ledger --role --complexity --risk --coordination --available --override --reason --ui --prefer-family --fallback --below-tier --ref --fail-on-low --implementer --phase --current --paths --exclude-provider --idempotency-key",
    ),
    visible: words(
      "--help --full --assets --catalog --surface-rule --run-id --rubric --role --complexity --risk --coordination --available --override --reason --fallback --below-tier --ref --fail-on-low --implementer --phase --current --paths",
    ),
    paths: words("--assets --catalog --repo-dir --plan --plans-dir --ledger --paths"),
    // `splitSelectArgs` takes the exact `--now` and `--ledger` first; other spellings land here.
    unhandled: { "--now": null, "--catalog": null, "--ledger": null },
  },
  defer: {
    ordered: words(
      "--help --full --assets --now --catalog --repo --plan --ledger --ref --role --complexity --risk --coordination --available --implementer --ui --prefer-family --below-tier --user-hold --needs --after --on-recovery --pool-busy --pool-cap --idempotency-key",
    ),
    visible: words(
      "--help --full --repo --ref --role --complexity --risk --coordination --available --implementer --ui --prefer-family --below-tier --user-hold --needs --after --on-recovery --pool-busy --pool-cap",
    ),
    paths: words("--assets --catalog --plan --ledger"),
    unhandled: { "--catalog": null },
  },
  escalate: {
    ordered: words(
      "--help --full --assets --now --catalog --repo-name --role --ref --current --cause --available --findings --complexity --risk --coordination --implementer --dry-run --run-id --approved --to --ledger --idempotency-key",
    ),
    visible: words(
      "--help --full --assets --now --catalog --repo-name --role --ref --current --cause --available --findings --complexity --risk --coordination --implementer --dry-run --run-id --to --ledger",
    ),
    paths: words("--assets --catalog --ledger"),
    unhandled: {},
  },
};

const asciiSpace = " \t\n\v\f\r\x1c\x1d\x1e\x1f";

export function pyStripAscii(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && asciiSpace.includes(value[start] ?? "")) start++;
  while (end > start && asciiSpace.includes(value[end - 1] ?? "")) end--;
  return value.slice(start, end);
}

export const commandExample = (
  command: string,
  args: readonly string[],
  lead: readonly string[] = [],
): string =>
  ["python3", skillFile("scripts/orch.py"), ...lead, command, ...args].map(shellQuote).join(" ");
