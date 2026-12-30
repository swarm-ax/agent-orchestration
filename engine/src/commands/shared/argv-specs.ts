import type { ArgparseSpec, ArgsSpec, Rules, Args } from "./argv.ts";
import { deferNow } from "./result.ts";

// Full parser order and help visibility, including flags handled by other command modes.
const words = (text: string) => text.split(" ");
function grammar(command: string, flags: string, extra: Partial<ArgparseSpec>): ArgparseSpec {
  const alias = extra.aliases ? " --repo-dir" : "";
  const options = words(`-h --help --full --assets --now ${flags} --idempotency-key${alias}`);
  return {
    command,
    options,
    complete: true,
    switches: extra.switches ?? ["--full"],
    required: extra.required ?? [],
    valued: extra.valued ?? {},
    visible: extra.visible ?? options.slice(0, alias ? -2 : -1),
    usage: extra.usage ?? "orch.py " + command + " [options]",
    paths: extra.paths ?? [],
    positionals: extra.positionals ?? [],
    exclusive: extra.exclusive ?? [],
    aliases: extra.aliases ?? {},
    ints: extra.ints ?? [],
    variadic: extra.variadic ?? [],
  };
}
export const syntax: Readonly<Record<string, ArgparseSpec>> = {
  item: grammar(
    "item",
    "--repo --plans-dir --new --state --note --ref --needs-owner --no-needs-owner --after --thread --owner-thread --thread-harness --replace-thread --json --apply --receipt --event-file --snapshot --worker-run --only --dispatch --catalog --selection --expected --observed --ledger --pay-per-use-approved --role --complexity --risk --provider --model --effort --service-tier --executed-model --abandon-dispatch --multi-item --check-plan --complete-event --from --source --failure-class --skip --by-ref --fields --limit",
    {
      usage:
        "orch.py item <plan> <id-or-title> [options] | item lifecycle <plan> (--event-file JSON | --snapshot JSON) | item sync <plan> [--receipt] [--apply] | item ready <plan> | item handoff <plan>",
      visible: words(
        "-h --help --plans-dir --new --state --note --ref --needs-owner --no-needs-owner --after --thread --thread-harness --replace-thread --json --apply --dispatch --from",
      ),
      paths: words("--assets --repo --plans-dir --catalog --ledger --repo-dir"),
      switches: words(
        "--full --new --no-needs-owner --json --apply --receipt --pay-per-use-approved --abandon-dispatch --multi-item --check-plan",
      ),
      positionals: words("plan item"),
      required: words("plan"),
      exclusive: [
        words("--needs-owner --no-needs-owner"),
        words("--event-file --snapshot"),
        words("--selection --expected"),
      ],
      aliases: { "--repo-dir": "--repo" },
      valued: {
        "--role": words("implementer reviewer orchestrator"),
        "--complexity": words("trivial standard hard frontier"),
        "--risk": words("low medium high"),
        "--failure-class": words("quota rate-limit infra refusal context-cap tool unknown none"),
      },
    },
  ),
  plan: grammar("plan", "--note --outcome --repo --plans-dir", {
    paths: words("--assets --repo --plans-dir --repo-dir"),
    positionals: words("operation plan"),
    required: words("operation plan"),
    aliases: { "--repo-dir": "--repo" },
    valued: {
      operation: words("close reopen"),
      "--outcome": words("done dropped"),
    },
  }),
  decide: grammar("decide", "--reject --reuse --source --repo --plans-dir", {
    visible: words("-h --help --full --assets --now --reject --source --repo --plans-dir"),
    paths: words("--assets --repo --plans-dir --repo-dir"),
    switches: words("--full --reject"),
    positionals: words("plan id decision"),
    required: words("plan id"),
    aliases: { "--repo-dir": "--repo" },
  }),
  launch: grammar(
    "launch",
    "--catalog --plans-dir --print-brief --check-brief --parent --brief-role --ref --run-id --head --phase --doc-review --no-doc-review --review-required --available --no-probe --ledger --out --conversation-language --harness --resume --codex-profile --run-resume --paths --exclude-provider",
    {
      usage: "orch.py launch <spec> [options]",
      visible: words(
        "-h --help --full --assets --now --catalog --plans-dir --print-brief --check-brief --available --no-probe --out --conversation-language --harness --resume --codex-profile --paths --exclude-provider",
      ),
      paths: words("--assets --catalog --plans-dir --check-brief --ledger --out --paths"),
      switches: words("--full --print-brief --doc-review --no-doc-review --no-probe"),
      variadic: words("--paths"),
      positionals: words("spec"),
      exclusive: [words("--print-brief --check-brief")],
      valued: {
        "--brief-role": words("implementer reviewer orchestrator"),
        "--phase": words("prepare implement"),
        "--review-required": words("yes no"),
      },
    },
  ),
  pause: grammar("pause", "--catalog --plan --item --ref --plans-dir --reason --available", {
    paths: words("--assets --catalog"),
    required: words("--plan --reason"),
    exclusive: [words("--item --ref")],
  }),
  resume: grammar("resume", "--catalog --plan --item --ref --plans-dir", {
    paths: words("--assets --catalog"),
    required: words("--plan"),
    exclusive: [words("--item --ref")],
  }),
  "ledger-check": grammar(
    "ledger-check",
    "--repo --repo-dir --repair --migrate --plans-dir --ledger",
    {
      paths: words("--assets --repo-dir --plans-dir --ledger"),
      switches: words("--full --repair --migrate"),
    },
  ),
  handback: grammar(
    "handback",
    "--catalog --receipt --query --report --ref --expect-pr --design-block --run-id --effective --candidates --repo --repo-dir --ledger",
    {
      paths: words("--assets --catalog --receipt --report --repo-dir --ledger"),
      switches: words("--full --expect-pr --design-block"),
      required: words("--ref"),
      valued: { "--query": words("errors summary") },
    },
  ),
  history: grammar(
    "history",
    "--catalog --ledger --calibration --models --all --json --check --pacing --by-skill-version --gates --compare --since --complexity --risk --repo --usage --context --quality-events --no-quality-events --hide-amounts --plans-dir --ref --last --role --by",
    {
      usage: "orch.py history [options] [--ledger FILE]",
      visible: words(
        "-h --help --full --assets --now --catalog --calibration --models --pacing --gates --compare --since --complexity --risk --repo --usage --context --quality-events --no-quality-events --hide-amounts --plans-dir --ref --last --role --by",
      ),
      paths: words("--assets --catalog --ledger --plans-dir"),
      switches: words(
        "--full --calibration --models --all --json --check --pacing --by-skill-version --gates --usage --context --quality-events --no-quality-events --hide-amounts",
      ),
      ints: words("--last"),
      exclusive: [
        words(
          "--calibration --models --pacing --by-skill-version --gates --compare --usage --context",
        ),
      ],
      valued: {
        "--complexity": words("trivial standard hard frontier"),
        "--risk": words("low medium high"),
        "--role": words("implementer reviewer orchestrator unknown"),
      },
    },
  ),
  report: grammar(
    "report",
    "--available --repo --event --kind --conversation-language --ledger --plan --item --state",
    {
      paths: words("--assets --repo --ledger --plan --repo-dir"),
      required: words("--event --kind"),
      aliases: { "--repo-dir": "--repo" },
      valued: { "--kind": words("update ack resource-release no-reply") },
    },
  ),
  digest: grammar("digest", "--catalog --from --input --state-db --run-id", {
    paths: words("--assets --catalog --input --state-db"),
    required: words("--from"),
    valued: { "--from": words("codex t3") },
  }),
  backlog: grammar("backlog", "--repo --repo-dir --plan --ledger --plans-dir", {
    paths: words("--assets --repo-dir --ledger --plans-dir"),
    required: words("--repo"),
  }),
  "prod-check": grammar(
    "prod-check",
    "--repo --target --landed --revision --remote --active-incident --plan-exception --observation-until --window-approved --change-approved",
    {
      paths: words("--assets --repo --target --repo-dir"),
      switches: words("--full --landed --plan-exception --window-approved --change-approved"),
      required: words("--target"),
      aliases: { "--repo-dir": "--repo" },
    },
  ),
};

/** Apply the handler's restrictions only after the complete syntax has passed. */
export function projectArgs(
  spec: ArgsSpec,
  rules: Rules,
  flags: Args["flags"],
  positionals: readonly string[],
  occurrences: readonly [string, string | true, string][],
): Args {
  const repeated = new Map<string, string[]>();
  for (const [name, value, token] of occurrences) {
    rules.token(token);
    if (value === true) {
      if (!spec.switches.includes(name)) deferNow("flag needs argparse");
      continue;
    }
    if (!Object.hasOwn(spec.valued, name)) deferNow("flag needs argparse");
    if (!rules.value(value, name)) deferNow("flag value needs argparse");
    if (spec.valued[name]?.includes(value) === false) deferNow("invalid choice");
    if (spec.repeat?.includes(name) === true) {
      const list = repeated.get(name) ?? [];
      list.push(value);
      repeated.set(name, list);
    }
  }
  for (const [at, value] of positionals.entries()) {
    rules.token(value);
    if (!rules.value(value, spec.positionals?.[at] ?? "")) deferNow("positional needs argparse");
  }
  return { flags, repeated, positionals };
}

export const actionLabel = (spec: ArgparseSpec, flag: string): string =>
  flag === "--help" || flag === "-h"
    ? "-h/--help"
    : flag === "--repo" && spec.aliases?.["--repo-dir"] === "--repo"
      ? "--repo/--repo-dir"
      : ["--quality-events", "--no-quality-events"].includes(flag)
        ? "--quality-events/--no-quality-events"
        : ["--doc-review", "--no-doc-review"].includes(flag)
          ? "--doc-review/--no-doc-review"
          : flag;
