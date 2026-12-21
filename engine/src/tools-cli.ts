import { closeSync, constants, fstatSync, openSync, readdirSync, readSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { pythonRegex } from "./parity/regex.ts";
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
import { buildReviewPack, runReviewSieve } from "./review-pack/entry.ts";
import {
  compareSemver,
  compileRuleCards,
  diffVersions,
  formatRuleCard,
  lookupRuleCard,
} from "./rule-cards/entry.ts";
import { gitDiff, parseUnifiedDiff } from "./tools-cli-diff.ts";
import { readDagSpec } from "./tools-cli-spec.ts";

const refsDir = fileURLToPath(
  new URL("../../skills/agent-orchestration/references/", import.meta.url),
);
const MAX_INPUT_BYTES = 32 * 1024 * 1024;
const inputTooLarge = "Input exceeds the 32 MiB limit";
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
  "review-pack": [
    "Usage: review-pack (--diff FILE | --base SHA --head SHA) [--range-diff FILE]",
    "                   [--high-risk GLOB]... [--max-bytes N] [--sieve-only] [--json]",
    "Exits 1 on sieve blockers and 2 on invalid input.",
  ].join("\n"),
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

function readBounded(fd: number): string {
  const chunk = new Uint8Array(64 * 1024);
  const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
  const parts: string[] = [];
  let remaining = MAX_INPUT_BYTES;
  let length: number;
  do {
    length = readSync(fd, chunk, 0, Math.min(chunk.length, remaining + 1), null);
    if (length === 0) break;
    if (length > remaining) throw new Error(inputTooLarge);
    remaining -= length;
    parts.push(decoder.decode(chunk.subarray(0, length), { stream: true }));
  } while (length > 0);
  parts.push(decoder.decode());
  return parts.join("");
}

export function readFile(path: string, flag: string): string {
  try {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = fstatSync(fd);
      if (!info.isFile()) throw new Error("Expected a regular file");
      if (info.size > MAX_INPUT_BYTES) throw new Error(inputTooLarge);
      return readBounded(fd);
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    throw new Error(`${flag}: use a readable regular file (${String(error)})`);
  }
}

function integer<Flag extends string>(
  flag: Flag,
  value: string | undefined,
): Partial<Record<Flag, number>> {
  if (value === undefined) return {};
  const number = Number(value);
  if (!pythonRegex("^[0-9]+$").test(value) || !Number.isSafeInteger(number))
    throw new Error(
      `--${flag.split(pythonRegex("(?=[A-Z])")).join("-").toLowerCase()} expects a non-negative safe integer`,
    );
  return { [flag]: number } as Record<Flag, number>;
}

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

function readDiff(file: string | undefined, base: string | undefined, head: string | undefined) {
  if (file !== undefined && base === undefined && head === undefined) {
    return { patch: readFile(file, "--diff"), base: "patch-base", head: "patch-head" };
  }
  if (file !== undefined || base === undefined || head === undefined)
    throw new Error("Pass either --diff FILE or both --base SHA and --head SHA");
  const patch = gitDiff(base, head);
  return { patch, base, head };
}

function reviewPack(args: string[]): number {
  const { values } = parseArgs({
    args,
    options: {
      ...common,
      diff: string,
      base: string,
      head: string,
      "range-diff": string,
      "high-risk": { ...string, multiple: true },
      "max-bytes": string,
      "sieve-only": boolean,
    },
  });
  if (values.help === true) {
    console.log(usage["review-pack"]);
    return 0;
  }
  const budget = integer("maxBytes", values["max-bytes"]);
  const { patch, base, head } = readDiff(values.diff, values.base, values.head);
  const input = { base, head, files: parseUnifiedDiff(patch) };
  const sieve = runReviewSieve(input);
  const range = values["range-diff"];
  const pack =
    values["sieve-only"] === true
      ? undefined
      : buildReviewPack({
          ...input,
          ...budget,
          highRiskGlobs: values["high-risk"] ?? [],
          ...(range === undefined
            ? {}
            : {
                rangeDiffLines: readFile(range, "--range-diff").split(
                  pythonRegex(String.raw`\r?\n`),
                ),
              }),
        });
  if (values.json === true)
    console.log(JSON.stringify(pack === undefined ? sieve : { sieve, pack }));
  else {
    console.log(sieve.pass ? "Review sieve passed." : "Review sieve found blockers.");
    for (const finding of [...sieve.blockers, ...sieve.warnings])
      console.log(
        `${finding.severity} ${finding.rule}${finding.file !== undefined ? ` (${finding.file}${finding.line === undefined ? "" : `:${finding.line}`})` : ""}: ${finding.message}`,
      );
    if (pack) console.log(pack.markdown.trimEnd());
  }
  return sieve.pass ? 0 : 1;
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
    if (command === "review-pack") return reviewPack(args);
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
