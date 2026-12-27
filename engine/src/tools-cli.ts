import { readdirSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import {
  DEFAULT_MAX_BATCH_BYTES,
  DEFAULT_MAX_BATCH_LINE_BYTES,
  checkPipeKillSwitch,
  executeBatch,
  executePipe,
  parseJsonlBatch,
  resolveTemplate,
  validatePipe,
  type DagObject,
} from "./pipe/executor.ts";
import {
  compareSemver,
  compileRuleCards,
  diffVersions,
  formatRuleCard,
  lookupRuleCard,
} from "./rule-cards/entry.ts";
import { integer, readBounded, readFile } from "./tools-cli-input.ts";
import { reviewPackUsage, runReviewPackCli } from "./tools-cli-pack.ts";
import { readDagSpec } from "./tools-cli-spec.ts";

const refsDir = fileURLToPath(
  new URL("../../skills/agent-orchestration/references/", import.meta.url),
);
const string = { type: "string" } as const;
const boolean = { type: "boolean" } as const;
const common = { json: boolean, help: { ...boolean, short: "h" } } as const;
const tokenOptions = { ...common, "max-tokens": string };
const usage = {
  rule: [
    "Usage: rule <topic> [--harness H] [--branch B] [--max-tokens N] [--refs-dir DIR] [--json]",
    "       rule diff-version <from>..<to> [--changelog FILE] [--max-tokens N] [--json]",
    "Defaults to the bundled references and changelog. No matching cards exits 0.",
  ].join("\n"),
  "review-pack": reviewPackUsage,
  pipe: [
    "Usage: pipe <@post-impl|@batch-dispatch|@post-review|spec.json> [--dry-run]",
    "            [--params JSON] [--idempotency-key KEY] [--state-db PATH]",
    "            [--max-output-bytes N] [--json]",
    "       pipe batch [--file FILE] [--dry-run] [--idempotency-key KEY]",
    "                  [--state-db PATH] [--max-line-bytes N] [--json]",
    "Defaults: --max-line-bytes 65536, --max-output-bytes 16384, live unless AO_PIPE=0.",
    "A template stops with exit 3 and the primitive's action: line when a step does not clear the next.",
    "Params use orch.py flag names. Required: @post-impl ref,report,base,implementer,available,",
    "complexity,risk; @post-review ref,risk,result; @batch-dispatch items [{spec}] (launch specs).",
  ].join("\n"),
};

function operand(positionals: string[], name: string): string {
  const [value] = positionals;
  if (positionals.length !== 1 || value === undefined || value.trim() === "")
    throw new Error(`Pass exactly one ${name}`);
  return value;
}

function versionDiff(args: string[]): number {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { ...tokenOptions, changelog: string },
  });
  if (values.help === true) {
    console.log(usage.rule);
    return 0;
  }
  const parts = operand(positionals, "<from>..<to>").split("..");
  const [from, to] = parts;
  if (parts.length !== 2 || from === undefined || from === "" || to === undefined || to === "")
    throw new Error("Pass a SemVer range like 1.0.0..1.1.0");
  if (compareSemver(from, to) > 0) throw new Error("Pass the older version first in <from>..<to>");
  const result = diffVersions(
    readFile(values.changelog ?? join(refsDir, "changelog.md"), "--changelog"),
    from,
    to,
    integer("maxTokens", values["max-tokens"]),
  );
  console.log(
    values.json === true
      ? JSON.stringify(result)
      : result.markdown || "No version entries within the range and budget.",
  );
  return 0;
}

function rule(args: string[]): number {
  if (args[0] === "diff-version") return versionDiff(args.slice(1));
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { ...tokenOptions, harness: string, branch: string, "refs-dir": string },
  });
  if (values.help === true) {
    console.log(usage.rule);
    return 0;
  }
  const topic = operand(positionals, "<topic>");
  const budget = integer("maxTokens", values["max-tokens"]);
  const root = values["refs-dir"] ?? refsDir;
  const sources = readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
    .map(({ name: file }) => ({ file, markdown: readFile(join(root, file), "--refs-dir") }));
  const cards = lookupRuleCard(compileRuleCards(sources, budget), {
    topic,
    ...(values.harness === undefined ? {} : { harness: values.harness }),
    ...(values.branch === undefined ? {} : { branch: values.branch }),
  });
  console.log(
    values.json === true
      ? JSON.stringify(cards)
      : cards.map(formatRuleCard).join("\n\n") || "No matching rule cards.",
  );
  return 0;
}

function pipeBackend(): "python" | "ts" {
  return process.env.AO_ENGINE === "ts" ? "ts" : "python";
}

function pipeBatch(args: string[]): number {
  const { values } = parseArgs({
    args,
    options: {
      ...common,
      file: string,
      "idempotency-key": string,
      "state-db": string,
      "max-line-bytes": string,
      "dry-run": boolean,
    },
  });
  if (values.help === true) {
    console.log(usage.pipe);
    return 0;
  }
  const { maxLineBytes } = integer("maxLineBytes", values["max-line-bytes"]);
  if (maxLineBytes !== undefined && maxLineBytes < 1) {
    throw new Error("--max-line-bytes expects a positive safe integer");
  }
  const input = values.file === undefined ? readBounded(0) : readFile(values.file, "--file");
  const steps = parseJsonlBatch(input, {
    maxInputBytes: DEFAULT_MAX_BATCH_BYTES,
    maxLineBytes: maxLineBytes ?? DEFAULT_MAX_BATCH_LINE_BYTES,
  });
  const result = executeBatch(steps, {
    backend: pipeBackend(),
    ...(values["idempotency-key"] === undefined
      ? {}
      : { idempotencyKey: values["idempotency-key"] }),
    ...(values["state-db"] === undefined ? {} : { stateDbPath: values["state-db"] }),
    ...(values["dry-run"] === true ? { dryRun: true } : {}),
  });
  for (const item of result.results) console.log(JSON.stringify(item));
  return result.exitCode;
}

function printDryRunPipe(
  spec: ReturnType<typeof resolveTemplate>,
  template: string | null,
  idempotencyKey: string | undefined,
  maxOutputBytes: number | undefined,
  json: boolean,
): number {
  const steps = validatePipe(spec).map(({ id, operation }) => ({ id, operation }));
  const result = {
    template,
    maxIterations: spec.maxIterations ?? 16,
    idempotencyKey,
    steps,
  };
  const output = JSON.stringify(result, null, json ? undefined : 2);
  if (
    maxOutputBytes !== undefined &&
    new TextEncoder().encode(output + "\n").length > maxOutputBytes
  )
    throw new Error("Increase --max-output-bytes to fit the complete dry-run plan");
  console.log(output);
  return 0;
}

function pipe(args: string[]): number {
  if (args[0] === "batch") return pipeBatch(args.slice(1));
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      ...common,
      params: string,
      "idempotency-key": string,
      "state-db": string,
      "max-output-bytes": string,
      "dry-run": boolean,
    },
  });
  if (values.help === true) {
    console.log(usage.pipe);
    return 0;
  }
  const target = operand(positionals, "<template or spec.json>");
  if (values["dry-run"] !== true) checkPipeKillSwitch();
  const { maxOutputBytes } = integer("maxOutputBytes", values["max-output-bytes"]);
  const template = target.startsWith("@") ? target : null;
  if (template === null && values.params !== undefined)
    throw new Error("--params requires a template");
  const params: unknown = JSON.parse(values.params ?? "{}");
  if (params === null || typeof params !== "object" || Array.isArray(params))
    throw new Error("--params must be a JSON object");
  const spec =
    template === null
      ? readDagSpec(JSON.parse(readFile(target, "<spec.json>")))
      : resolveTemplate(template, params as DagObject);
  if (values["dry-run"] === true)
    return printDryRunPipe(
      spec,
      template,
      values["idempotency-key"],
      maxOutputBytes,
      values.json === true,
    );
  const result = executePipe(spec, {
    backend: pipeBackend(),
    ...(values["idempotency-key"] === undefined
      ? {}
      : { idempotencyKey: values["idempotency-key"] }),
    ...(values["state-db"] === undefined ? {} : { stateDbPath: values["state-db"] }),
    ...(maxOutputBytes === undefined ? {} : { maxOutputBytes }),
  });
  console.log(JSON.stringify(result, null, values.json === true ? undefined : 2));
  return result.exitCode;
}

export function runToolsCli(command: keyof typeof usage, args: string[]): number {
  try {
    if (command === "rule") return rule(args);
    if (command === "review-pack") return runReviewPackCli(args);
    return pipe(args);
  } catch (error) {
    const message = (error instanceof Error ? error.message : String(error))
      .replaceAll("\r", " ")
      .replaceAll("\n", " ");
    const help = command === "rule" && args[0] === "diff-version" ? "rule diff-version" : command;
    console.error(`${message}; action: see ${help} --help`);
    return 2;
  }
}
