import { flagText, parseFlags, type Flags, type Spec } from "../../commands-retro/argv.ts";
import { PLAIN_REPO } from "../../commands-retro/retro-check.ts";
import { deferNow, refuse } from "../../commands-retro/types.ts";
import type { Request } from "./route.ts";

const RETRO_UPSTREAM: Spec = {
  command: "retro-check",
  usageTail: " (scale: --full --help)",
  valued: {
    "--repo": null,
    "--upstream": null,
    "--claim": null,
    "--target-repo": null,
    "--upstream-issue": null,
    "--now": null,
    "--issue-body": null,
    "--owner-approved": null,
    "--severity": ["P0", "P1", "P2", "P3"],
    "--issue": null,
    "--rows": null,
    "--base": null,
    "--head": null,
    "--diff-base": null,
    "--signature": null,
  },
  switches: ["--release"],
  required: ["--repo"],
  exclusive: [["--rows", "--issue", "--release"]],
};

/** The flags required by the upstream route. */
export function parseUpstream(argv: readonly string[]): Flags {
  const flags = parseFlags(RETRO_UPSTREAM, argv);
  return flags.has("--upstream")
    ? flags
    : refuse("pass --upstream with the tracking issue URL", "missing --upstream");
}

/** `_retro_mode_valid` for an `--upstream` run (no dispatch, file or landing lane can be set). */
function refusalOf(
  get: (name: string) => string | undefined,
  release: boolean,
): string | undefined {
  const claimed = get("--claim") !== undefined;
  const filing = get("--issue") !== undefined || get("--rows") !== undefined || release;
  if (get("--owner-approved") !== undefined) return "use --owner-approved with --dispatch ITEM";
  if (get("--severity") !== undefined) return "use --severity when reserving a new --file GROUP";
  if (get("--head") !== undefined || get("--base") !== undefined)
    return "use --landing-lane for --head and --dispatch or --landing-lane for --base";
  if (filing || !claimed)
    return "use --upstream TRACKING-ISSUE with --target-repo OWNER/REPO and the active --claim";
  if (get("--diff-base") !== undefined)
    return "use --dispatch ITEM for --diff-base, --new-path or --deleted-path";
  return get("--signature") === undefined ? undefined : "use --dispatch ITEM with --signature";
}

/** The routing request, or the refusal the oracle prints before it touches any state. */
export function requestOf(flags: Flags): Request {
  const get = (name: string): string | undefined => flagText(flags, name);
  const repo = get("--repo") ?? "";
  if (!PLAIN_REPO.test(repo)) deferNow("repository name needs normalising");
  const problem = refusalOf(get, flags.has("--release"));
  if (problem !== undefined) refuse(problem);
  return {
    repo,
    claim: get("--claim") ?? "",
    upstream: get("--upstream") ?? "",
    target: get("--target-repo"),
    upstreamIssue: get("--upstream-issue"),
    now: get("--now"),
  };
}
