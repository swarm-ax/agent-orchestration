import { pythonRegex } from "../parity/regex.ts";
import { skillFile } from "../skill-dir.ts";
import {
  type Flags,
  LAUNCH_EXECUTION_FLAGS as execution,
  LAUNCH_MISSING_OPTIONS as missingOptions,
  launchFlag as flagOf,
  parseLaunchArgs,
} from "./launch-argv.ts";
import { checkBriefFile, missingSpecFile } from "./launch-brief.ts";
import { launchDiscovery } from "./launch-discovery.ts";
import { dispatchLaunch } from "./launch-dispatch.ts";
import {
  action,
  deferNow,
  type DispatchEnv,
  type DispatchResult,
  guarded,
  handled,
} from "./result.ts";

const roles = ["implementer", "reviewer", "orchestrator"];
const missingSpec = "pass SPEC to launch or use launch --check-brief FILE";
const simpleFile = pythonRegex(String.raw`^[A-Za-z0-9_][A-Za-z0-9_.-]*\Z`);
const extension = pythonRegex(String.raw`(?:\.launch)?\.ya?ml\Z`);
function missingFile(spec: string, env: DispatchEnv): boolean {
  if (!simpleFile.test(spec)) return false;
  return missingSpecFile(spec, spec.replace(extension, ""), env);
}

function validatePhase(flags: Flags): void {
  const phase = flagOf(flags, "--phase");
  if (phase !== undefined && !["prepare", "implement"].includes(phase))
    deferNow("flag needs argparse");
}

function runSpecLaunch(
  args: ReturnType<typeof parseLaunchArgs>,
  spec: string,
  discovery: { available: string | undefined; capabilities: boolean },
  hasExecution: boolean,
  printing: boolean,
  env: DispatchEnv,
): DispatchResult {
  const { flags, paths, clock, ledger } = args;
  const emit = (lines: string[]): DispatchResult =>
    printing ? handled(1, [], lines) : handled(1, lines);
  if (printing && hasExecution) {
    return emit([action("use --print-brief without --out, --run-id, or Codex execution options")]);
  }
  if (
    missingOptions.some((flag) => flags.has(flag)) &&
    !hasExecution &&
    !flags.has("--brief-role") &&
    missingFile(spec, env)
  ) {
    return emit([
      `error: spec file not found: ${spec}`,
      `error: 1 problem(s); action: fix ${spec} and rerun launch`,
    ]);
  }
  const optional = (name: string): string | undefined => {
    const value = flagOf(flags, name);
    return value === "" ? undefined : value;
  };
  return dispatchLaunch(
    spec,
    skillFile("catalog.yaml"),
    discovery.available,
    flagOf(flags, "--harness"),
    env,
    {
      paths,
      out: flagOf(flags, "--out"),
      profile: flagOf(flags, "--codex-profile"),
      resume: flagOf(flags, "--resume"),
      runResume: flagOf(flags, "--run-resume"),
      runId: optional("--run-id"),
      capabilities: discovery.capabilities,
      printBrief: printing,
      language: flagOf(flags, "--conversation-language"),
      phase: flagOf(flags, "--phase"),
      ref: optional("--ref"),
      head: optional("--head"),
      parent: args.parent,
      docReview: args.docReview,
      reviewRequired: flagOf(flags, "--review-required") !== "no",
      clock,
      ledger,
    },
  );
}

/** The environment `--assets`, `--plans-dir` and `--no-probe` select. */
function flaggedEnv(args: ReturnType<typeof parseLaunchArgs>, env: DispatchEnv): DispatchEnv {
  return {
    ...env,
    assetsPath: args.assets ?? env.assetsPath,
    assetsFlag: args.assets,
    plansDir: args.plansDir,
    skipProbe: args.flags.has("--no-probe"),
  };
}

export function runLaunch(argv: readonly string[], outer: DispatchEnv): DispatchResult {
  return guarded(() => {
    const args = parseLaunchArgs(argv);
    const { flags, positionals } = args;
    const env = flaggedEnv(args, outer);
    const check = flagOf(flags, "--check-brief");
    const role = flagOf(flags, "--brief-role");
    const printing = flags.has("--print-brief");
    validatePhase(flags);
    const first = positionals[0];
    const spec = first === undefined || first === "" ? undefined : first;
    if (positionals.length > 1 || (printing && check !== undefined)) deferNow("argparse decides");
    if (role !== undefined && !roles.includes(role)) deferNow("role choice");
    const discovery = launchDiscovery(flagOf(flags, "--available"), printing, env);
    if ("status" in discovery) return discovery;
    if (check !== undefined) return checkBriefFile(check, role, spec, env);
    const hasExecution = execution.some((name) => Boolean(flagOf(flags, name)));
    // Python prints the action line to stderr under --print-brief, where stdout carries the brief.
    if (spec === undefined) {
      return printing ? handled(1, [], [action(missingSpec)]) : handled(1, [action(missingSpec)]);
    }
    return runSpecLaunch(args, spec, discovery, hasExecution, printing, env);
  });
}
