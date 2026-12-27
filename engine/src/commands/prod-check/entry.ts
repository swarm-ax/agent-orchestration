import { preference, type Policy } from "../../core/entry.ts";
import { strip } from "../../core/yaml.ts";
import { utf8Io } from "../../host/text.ts";
import { cleanRef } from "../../projection/clean-ref.ts";
import type { Instant } from "../../supervision/text.ts";
import { parseFlagsWith, type Flags } from "../shared/argv.ts";
import { deferNow, guarded, handled, type CommandResult } from "../shared/result.ts";
import { gatePass, text, timestamp } from "./gate-pass.ts";
import {
  assetPath,
  checkoutPath,
  patterns,
  policyAt,
  printable,
  productionAssets,
  targetMatches,
  workingDirectory,
  type Scope,
} from "./host.ts";
import { rootOf, verifiedRemote } from "./landed.ts";

const spec = {
  command: "prod-check",
  valued: {
    "--repo": null,
    "--repo-dir": null,
    "--target": null,
    "--active-incident": null,
    "--observation-until": null,
    "--revision": null,
    "--remote": null,
    "--assets": null,
    "--now": null,
  },
  switches: ["--landed", "--plan-exception", "--window-approved", "--change-approved", "--full"],
  required: ["--target"],
  exclusive: [["--repo", "--repo-dir"]],
};

const answer = (code: number, action: string) => handled(code, [`action: ${action}`]);
const hold = (reason: string): never => deferNow(reason);
function checkPathOptions(flags: Flags): void {
  for (const name of ["--target", "--assets", "--repo", "--repo-dir"]) {
    const value = text(flags, name);
    if (value !== undefined && strip(value) === "")
      deferNow("prod-check empty path option needs argparse");
  }
}

function checkObservation(rawNow: string | undefined, until: Instant): void {
  const hasNow = rawNow !== undefined && rawNow !== "";
  const explicit = hasNow ? timestamp(rawNow) : undefined;
  if (hasNow && explicit?.offset !== true) deferNow("prod-check --now needs Python");
  const now = explicit?.micros ?? Date.now() * 1000;
  if (now < until.micros) hold("prod-check observation-window writes gate telemetry");
}

function production(
  flags: Flags,
  scope: Scope,
  policy: Policy,
  repo: string,
  path: string,
  incident: string,
  until: Instant | undefined,
): CommandResult {
  if (!flags.has("--landed") && !flags.has("--plan-exception") && incident === "")
    return hold("prod-check pending-land writes gate telemetry");

  const assets = productionAssets(path, scope);
  const windowMode =
    policy.fields.get("Prod-window-override") ?? preference(assets, "prod_window_override");
  if (until !== undefined && windowMode !== "allow" && !flags.has("--window-approved"))
    checkObservation(text(flags, "--now"), until);
  const mode = policy.fields.get("Prod-changes") ?? preference(assets, "prod_changes");
  if (mode === "ask" && !flags.has("--change-approved"))
    return hold("prod-check prod-approval writes gate telemetry");
  const action =
    mode === "direct-on-incident" && incident !== ""
      ? `act directly within incident ${cleanRef(incident)} and log the change`
      : "delegate with production scope, rollback, and required evidence";
  const prod = patterns(policy.fields.get("Prod") ?? "");
  const notes = gatePass(flags, { ...scope, assetsPath: path }, repo, prod, {
    mode,
    windowMode,
    incident,
    until,
  });
  const proof = !flags.has("--landed")
    ? []
    : [
        verifiedRemote(
          repo,
          scope.env,
          text(flags, "--revision") ?? "HEAD",
          text(flags, "--remote"),
          policy.fields.get("Prod-remote"),
          preference(assets, "prod_remote"),
        ),
      ];
  return handled(0, [...proof, ...notes(), `action: ${action}`]);
}

/** Production decisions and gate resolutions. Holds go through the oracle. */
export function runProdCheck(argv: readonly string[], scope: Scope): CommandResult {
  return guarded(() => {
    utf8Io(scope.env);
    const rules = {
      token: (token: string) => {
        if (token === "--ledger" || token.startsWith("--ledger="))
          deferNow("prod-check --ledger needs argparse");
        if (!printable.test(token)) deferNow("prod-check argument needs Python");
      },
      value: (value: string) => printable.test(value),
    };
    const flags = parseFlagsWith(rules, spec, argv);
    checkPathOptions(flags);
    if (Object.keys(scope.env).some((name) => name.startsWith("GIT_TRACE")))
      return deferNow("prod-check Git tracing may write files");
    const selected = text(flags, "--repo-dir") ?? text(flags, "--repo");
    const cwd = workingDirectory(scope);
    let repo = selected === undefined ? rootOf(cwd, scope.env) : checkoutPath(cwd, selected);
    const incident = strip(text(flags, "--active-incident") ?? "");
    if (flags.has("--active-incident") && incident === "")
      return answer(1, "provide the active incident ID with --active-incident or omit the flag");
    const rawUntil = text(flags, "--observation-until");
    const until = rawUntil === undefined ? undefined : timestamp(rawUntil);
    if (rawUntil !== undefined && until?.offset !== true)
      return answer(1, "pass an ISO timestamp with a UTC offset to --observation-until");

    let policy = policyAt(repo);
    if (!policy.found && selected !== undefined) {
      const root = rootOf(repo, scope.env);
      if (root !== repo) {
        repo = root;
        policy = policyAt(root);
      }
    }
    if (policy.errors.length > 0) return hold("prod-check prod-policy writes gate telemetry");
    const assets = text(flags, "--assets") ?? scope.assetsPath;
    const path = assetPath(cwd, assets);
    const target = text(flags, "--target") ?? "";
    const prod = patterns(policy.fields.get("Prod") ?? "");
    if (!prod.some((glob) => targetMatches(target, glob))) {
      const notes = gatePass(flags, { ...scope, assetsPath: path }, repo, prod);
      return handled(0, [...notes(), "action: apply the repository workflow for this target"]);
    }

    return production(flags, scope, policy, repo, path, incident, until);
  });
}
