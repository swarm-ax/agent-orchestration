import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { briefStream } from "../brief.ts";
import { strip } from "../core/yaml.ts";
import { readLaunchSpecForPrintBrief } from "./launch-spec.ts";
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

// `launch` resolves a model, reads the catalog and assets, and writes gates, ledger rows and payload
// files. The port answers only what Python answers before any of that: the usage refusals and
// `--check-brief`, which is the same `briefStream` check Python already calls. Compiling a brief
// (`--print-brief SPEC`) and every real launch defer.
const roles = ["implementer", "reviewer", "orchestrator"];
const missingSpec = "pass SPEC to launch or use launch --check-brief FILE";
const execution = ["--out", "--run-id", "--resume", "--codex-profile", "--run-resume"];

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

function hasWhitespace(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    if (strip(text[i] ?? "") === "") return true;
  }
  return false;
}

function printBriefRefusal(
  spec: string,
  cliHarness: string | undefined,
  env: DispatchEnv,
): DispatchResult {
  const summary = readLaunchSpecForPrintBrief(spec, env);
  if (cliHarness !== undefined && hasWhitespace(cliHarness)) {
    deferNow("harness flag contains whitespace");
  }
  const harness = cliHarness !== undefined && cliHarness !== "" ? cliHarness : summary.harness;
  if (harness === "") {
    return handled(
      1,
      [],
      [action("pass --harness NAME or set harness in SPEC to select the child's wait guidance")],
    );
  }
  if (!summary.compiled) {
    return handled(
      1,
      [],
      [action("set brief_inputs in SPEC before using --print-brief or --run-id")],
    );
  }
  return deferNow("brief compilation needs Python");
}

export function runLaunch(argv: readonly string[], env: DispatchEnv): DispatchResult {
  return guarded(() => {
    const args = readArgs(
      argv,
      ["--check-brief", "--brief-role", "--harness", ...execution],
      ["--print-brief"],
    );
    const check = flagValue(args, "--check-brief");
    const role = flagValue(args, "--brief-role");
    const cliHarness = flagValue(args, "--harness");
    const printing = args.flags.has("--print-brief");
    const first = args.positionals[0];
    const spec = first === undefined || first === "" ? undefined : first;
    if (args.positionals.length > 1 || (printing && check !== undefined))
      deferNow("argparse decides");
    if (!printing && cliHarness !== undefined) deferNow("flag needs argparse");
    if (role !== undefined && !roles.includes(role)) deferNow("role choice");
    const used = execution.filter((name) => args.flags.has(name));
    // An empty path flag has its own refusal in Python.
    if (used.some((name) => args.flags.get(name) === "")) deferNow("empty execution flag");
    if (check !== undefined) {
      if (used.length > 0) deferNow("execution flags beside --check-brief");
      return checkBriefFile(check, role, spec, env);
    }
    // Python prints the action line to stderr under --print-brief, where stdout carries the brief.
    const say = (text: string): DispatchResult =>
      printing ? handled(1, [], [action(text)]) : handled(1, [action(text)]);
    if (spec === undefined) return say(missingSpec);
    if (printing && used.length > 0) {
      return say("use --print-brief without --out, --run-id, or Codex execution options");
    }
    if (printing) return printBriefRefusal(spec, cliHarness, env);
    return deferNow("a launch resolves models and writes state");
  });
}
