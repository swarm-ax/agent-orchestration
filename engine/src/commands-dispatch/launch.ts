import { lstatSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import { briefStream } from "../brief.ts";
import { pythonRegex } from "../parity/regex.ts";
import { loadCatalog } from "../reviewer-selection/entry.ts";
import { skillFile } from "../skill-dir.ts";
import { printBrief } from "./launch-brief.ts";
import { dispatchLaunch } from "./launch-dispatch.ts";
import { plainPath, shellQuote } from "./pycompat.ts";
import {
  action,
  deferNow,
  type DispatchEnv,
  type DispatchResult,
  flagValue,
  guarded,
  handled,
  readArgs,
} from "./result.ts";

// argparse extends --paths until the next option. Keep these values out of positional parsing.
function splitPaths(argv: readonly string[]) {
  const paths: string[] = [];
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i] ?? "";
    if (token !== "--paths") {
      rest.push(token);
      continue;
    }
    const start = paths.length;
    while (i + 1 < argv.length && !(argv[i + 1] ?? "").startsWith("-")) paths.push(argv[++i] ?? "");
    if (paths.length === start) deferNow("launch --paths needs a path");
  }
  return { paths, rest };
}

const roles = ["implementer", "reviewer", "orchestrator"];
const missingSpec = "pass SPEC to launch or use launch --check-brief FILE";
const execution = ["--out", "--run-id", "--resume", "--codex-profile", "--run-resume"];
const simpleFile = pythonRegex(String.raw`^[A-Za-z0-9_][A-Za-z0-9_.-]*\Z`);
const extension = pythonRegex(String.raw`(?:\.launch)?\.ya?ml\Z`);
const pairs = pythonRegex(
  String.raw`^[A-Za-z0-9_.-]+:[A-Za-z0-9_.-]+(?:,[A-Za-z0-9_.-]+:[A-Za-z0-9_.-]+)*\Z`,
);
const missingOptions = ["--available", "--harness", "--phase"];

function absent(path: string): boolean {
  try {
    lstatSync(path);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

function missingFile(spec: string, env: DispatchEnv): boolean {
  if (!simpleFile.test(spec)) return false;
  const base = spec.replace(extension, "");
  if (
    ![spec, `${base}.payload.json`, `${base}.payload.txt`].every((p) => absent(resolve(env.cwd, p)))
  )
    return false;
  try {
    loadCatalog(skillFile("catalog.yaml"), env.assetsPath);
  } catch {
    return false;
  }
  return true;
}

function validateMissingOptions(args: ReturnType<typeof readArgs>): void {
  const harness = flagValue(args, "--harness");
  const phase = flagValue(args, "--phase");
  const available = flagValue(args, "--available");
  if (harness !== undefined && !["t3", "codex"].includes(harness)) deferNow("flag needs argparse");
  if (phase !== undefined && !["prepare", "implement"].includes(phase))
    deferNow("flag needs argparse");
  if (available !== undefined && !pairs.test(available)) deferNow("flag needs argparse");
  if (args.flags.has("--check-brief") && missingOptions.some((flag) => args.flags.has(flag)))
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
  args: ReturnType<typeof readArgs>,
  spec: string,
  used: string[],
  role: string | undefined,
  printing: boolean,
  paths: readonly string[],
  env: DispatchEnv,
): DispatchResult {
  const emit = (lines: string[]): DispatchResult =>
    printing ? handled(1, [], lines) : handled(1, lines);
  if (printing && used.length > 0) {
    return emit([action("use --print-brief without --out, --run-id, or Codex execution options")]);
  }
  // `--available` is checked against assets.yaml before the spec is read.
  if (printing && !args.flags.has("--available")) {
    return printBrief(spec, flagValue(args, "--harness"), env);
  }
  if (
    missingOptions.some((flag) => args.flags.has(flag)) &&
    used.length === 0 &&
    role === undefined &&
    missingFile(spec, env)
  ) {
    return emit([
      `error: spec file not found: ${spec}`,
      `error: 1 problem(s); action: fix ${spec} and rerun launch`,
    ]);
  }
  // Note from LN-2 review: Python applies Review-skip with --paths also to non-compiled reviewers.
  if (used.length > 0 || role !== undefined || printing) {
    return deferNow("a launch resolves models and writes state");
  }
  return dispatchLaunch(
    spec,
    skillFile("catalog.yaml"),
    flagValue(args, "--available"),
    flagValue(args, "--harness"),
    env,
    { paths, phase: flagValue(args, "--phase"), ref: flagValue(args, "--ref") },
  );
}

export function runLaunch(argv: readonly string[], env: DispatchEnv): DispatchResult {
  return guarded(() => {
    const { paths, rest } = splitPaths(argv);
    const args = readArgs(
      rest,
      ["--check-brief", "--brief-role", "--ref", ...execution, ...missingOptions],
      ["--print-brief"],
    );
    const check = flagValue(args, "--check-brief");
    const role = flagValue(args, "--brief-role");
    const printing = args.flags.has("--print-brief");
    validateMissingOptions(args);
    const first = args.positionals[0];
    const spec = first === undefined || first === "" ? undefined : first;
    if (args.positionals.length > 1 || (printing && check !== undefined))
      deferNow("argparse decides");
    if (role !== undefined && !roles.includes(role)) deferNow("role choice");
    const used = execution.filter((name) => args.flags.has(name));
    // An empty path flag has its own refusal in Python.
    if (used.some((name) => args.flags.get(name) === "")) deferNow("empty execution flag");
    if (
      (paths.length || args.flags.has("--ref")) &&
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
    return runSpecLaunch(args, spec, used, role, printing, paths, env);
  });
}
