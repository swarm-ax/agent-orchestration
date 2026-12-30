import { flagText, parseFlags, type Flags, type Spec } from "../../commands-retro/argv.ts";
import { PLAIN_REPO } from "../../commands-retro/retro-check.ts";
import { deferNow, refuse, type RetroEnv } from "../../commands-retro/types.ts";
import { blankPathOption, resolveRewrites } from "../shared/blank-path.ts";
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
    "--assets": null,
    "--ledger": null,
    "--repo-dir": null,
    "--plans-dir": null,
  },
  switches: ["--release", "--full"],
  required: ["--repo"],
  exclusive: [["--rows", "--issue", "--release"]],
};

/** Declared so the parser knows them; what they change on this route is Python's. */
const UNPORTED = ["--ledger", "--repo-dir", "--plans-dir", "--full"];

/**
 * The flags of a retro-check that routes upstream, or defer when it does not. Other routes have
 * their own parsers, so their argv is not read against this flag list.
 */
export function parseUpstream(argv: readonly string[]): Flags {
  if (!argv.some((token) => token === "--upstream" || token.startsWith("--upstream=")))
    deferNow("not an upstream route");
  if (blankPathOption(argv, ["--assets", "--ledger"])) deferNow("blank path needs Python");
  const flags = parseFlags(RETRO_UPSTREAM, argv);
  const unported = UNPORTED.find((name) => flags.has(name));
  if (unported !== undefined) deferNow(`${unported} needs Python`);
  return flags.has("--upstream") ? flags : deferNow("not an upstream route");
}

/** `--assets` over the default assets file, as Python opens it: no `~` expansion. */
export function upstreamEnv(flags: Flags, env: RetroEnv): RetroEnv {
  const given = flagText(flags, "--assets");
  const assetsPath = given ?? env.assetsPath;
  if (resolveRewrites(assetsPath)) deferNow("assets path needs Python");
  return { ...env, assetsPath };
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
    named: flags.has("--assets"),
  };
}
