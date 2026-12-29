import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { briefStream } from "../brief.ts";
import { pythonRegex } from "../parity/regex.ts";
import { skillFile } from "../skill-dir.ts";
import {
  type Flags,
  LAUNCH_EXECUTION_FLAGS as execution,
  LAUNCH_MISSING_OPTIONS as missingOptions,
  launchFlag as flagOf,
  parseLaunchArgs,
} from "./launch-argv.ts";
import { missingSpecFile } from "./launch-brief.ts";
import { dispatchLaunch } from "./launch-dispatch.ts";
import { plainPath, shellQuote } from "./pycompat.ts";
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
const pairs = pythonRegex(
  String.raw`^[A-Za-z0-9_.-]+:[A-Za-z0-9_.-]+(?:,[A-Za-z0-9_.-]+:[A-Za-z0-9_.-]+)*\Z`,
);

function missingFile(spec: string, env: DispatchEnv): boolean {
  if (!simpleFile.test(spec)) return false;
  return missingSpecFile(spec, spec.replace(extension, ""), env);
}

function validateMissingOptions(flags: Flags): void {
  const harness = flagOf(flags, "--harness");
  const phase = flagOf(flags, "--phase");
  const available = flagOf(flags, "--available");
  if (harness !== undefined && !["t3", "codex"].includes(harness)) deferNow("flag needs argparse");
  if (phase !== undefined && !["prepare", "implement"].includes(phase))
    deferNow("flag needs argparse");
  if (available !== undefined && !pairs.test(available)) deferNow("flag needs argparse");
  if (flags.has("--check-brief") && missingOptions.some((flag) => flags.has(flag)))
    deferNow("flag needs argparse");
}

function checkBriefFile(
  file: string,
  role: string | undefined,
  spec: string | undefined,
  env: DispatchEnv,
): DispatchResult {
  if (file === "" || file.startsWith("~") || file.includes("\0")) deferNow("path needs Python");
  if (spec !== undefined) {
    return handled(1, [action("run launch --check-brief FILE [--brief-role ROLE] by itself")]);
  }
  let bytes: Buffer;
  try {
    bytes = readFileSync(resolve(env.cwd, file));
  } catch {
    return handled(1, [action("restore read access to the brief and rerun launch --check-brief")]);
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return deferNow("not UTF-8");
  }
  // Python's `read_text` folds CRLF and CR into LF.
  const request = {
    mode: "check",
    text: text.replaceAll("\r\n", "\n").replaceAll("\r", "\n"),
    ...(role === undefined ? {} : { role }),
  };
  const reply = briefStream(JSON.stringify(request));
  if (!("missing" in reply)) deferNow("brief engine refused the check");
  if (reply.missing.length === 0) return handled(0, ["ok: brief fields present"]);
  const shown = plainPath(file);
  if (shown === undefined) deferNow("path Python would normalize");
  const rerun = [
    "orch.py",
    "launch",
    "--check-brief",
    shown,
    ...(role === undefined ? [] : ["--brief-role", role]),
  ];
  return handled(1, [
    ...reply.missing.map((field) => `error: missing or empty ${field}`),
    action(`add these non-empty FIELD: blocks and run ${rerun.map(shellQuote).join(" ")}`),
  ]);
}

function runSpecLaunch(
  args: ReturnType<typeof parseLaunchArgs>,
  spec: string,
  used: string[],
  role: string | undefined,
  printing: boolean,
  env: DispatchEnv,
): DispatchResult {
  const { flags, paths, clock, ledger } = args;
  const emit = (lines: string[]): DispatchResult =>
    printing ? handled(1, [], lines) : handled(1, lines);
  if (printing && used.length > 0) {
    return emit([action("use --print-brief without --out, --run-id, or Codex execution options")]);
  }
  // `--available` is checked against assets.yaml before the spec is read.
  if (printing && flags.has("--conversation-language")) deferNow("brief language needs Python");
  if (printing && flags.has("--available")) deferNow("brief discovery needs Python");
  if (
    missingOptions.some((flag) => flags.has(flag)) &&
    used.length === 0 &&
    role === undefined &&
    missingFile(spec, env)
  ) {
    return emit([
      `error: spec file not found: ${spec}`,
      `error: 1 problem(s); action: fix ${spec} and rerun launch`,
    ]);
  }
  return dispatchLaunch(
    spec,
    skillFile("catalog.yaml"),
    flagOf(flags, "--available"),
    flagOf(flags, "--harness"),
    env,
    {
      paths,
      out: flagOf(flags, "--out"),
      profile: flagOf(flags, "--codex-profile"),
      resume: flagOf(flags, "--resume"),
      runResume: flagOf(flags, "--run-resume"),
      runId: flagOf(flags, "--run-id"),
      printBrief: printing,
      language: flagOf(flags, "--conversation-language"),
      phase: flagOf(flags, "--phase"),
      ref: flagOf(flags, "--ref"),
      parent: flagOf(flags, "--parent"),
      clock,
      ledger,
    },
  );
}

export function runLaunch(argv: readonly string[], env: DispatchEnv): DispatchResult {
  return guarded(() => {
    const args = parseLaunchArgs(argv);
    const { flags, paths, positionals } = args;
    const check = flagOf(flags, "--check-brief");
    const role = flagOf(flags, "--brief-role");
    const printing = flags.has("--print-brief");
    validateMissingOptions(flags);
    const first = positionals[0];
    const spec = first === undefined || first === "" ? undefined : first;
    if (positionals.length > 1 || (printing && check !== undefined)) deferNow("argparse decides");
    if (role !== undefined && !roles.includes(role)) deferNow("role choice");
    const used = execution.filter((name) => flags.has(name));
    // An empty path flag has its own refusal in Python.
    if (used.some((name) => flags.get(name) === "")) deferNow("empty execution flag");
    if (
      (paths.length || flags.has("--ref")) &&
      (check !== undefined || printing || spec === undefined)
    )
      deferNow("compiled launch options require a dispatch");
    if (check !== undefined) {
      if (used.length > 0) deferNow("execution flags beside --check-brief");
      return checkBriefFile(check, role, spec, env);
    }
    // Python prints the action line to stderr under --print-brief, where stdout carries the brief.
    if (spec === undefined) {
      return printing ? handled(1, [], [action(missingSpec)]) : handled(1, [action(missingSpec)]);
    }
    return runSpecLaunch(args, spec, used, role, printing, env);
  });
}
