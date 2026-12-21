import { randomUUID } from "node:crypto";
import {
  closeSync,
  lstatSync,
  openSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import process from "node:process";
import { parseArgs } from "node:util";

import {
  planLookupCommand,
  planReadyCommand,
  planSyncCommand,
  readPlanTable,
} from "./ctx-cli-plan.ts";
import { pythonRegex } from "./parity/regex.ts";
import {
  assertAbsolutePosixPath,
  assertNonEmptyText,
  assertWellFormedNoNul,
  bindContext,
  canonicalJson,
  clearContext,
  formatCompactSchema,
  loadContext,
  pruneExpiredContexts,
  SessionContextError,
  validateSessionContext,
} from "./session-ctx/entry.ts";
import type { ArgFieldSpec, CommandSchema } from "./session-ctx/entry.ts";

const ttlSeconds = 86_400;
const maxBytes = 1536;
const kneeTokens = 180_000;
const session = { flag: "--session", type: "string", required: true } as const;
const dir = { flag: "--dir", type: "string" } as const;
const json = { flag: "--json", type: "boolean" } as const;
const planFile = { flag: "<plan.md>", type: "string", required: true } as const;
const ctxOutput = { dir, json };
const commandFields = {
  "ctx-bind": {
    session,
    repoDir: { flag: "--repo-dir", type: "string", inheritFrom: "repoDir" },
    repo: { flag: "--repo", type: "string", inheritFrom: "repo" },
    planPath: { flag: "--plan", type: "string", inheritFrom: "planPath" },
    ownerThread: { flag: "--owner-thread", type: "string", inheritFrom: "ownerThread" },
    harness: { flag: "--harness", type: "string", inheritFrom: "harness" },
    activeItem: { flag: "--active-item", type: "string", inheritFrom: "activeItem" },
    available: { flag: "--available", type: "string", inheritFrom: "available" },
    ttlSeconds: { flag: "--ttl-seconds", type: "integer", default: ttlSeconds },
    ...ctxOutput,
  },
  "ctx-show": { session, ...ctxOutput },
  "ctx-clear": { session, ...ctxOutput },
  "ctx-prune": ctxOutput,
  "plan-capsule": {
    planFile,
    maxBytes: { flag: "--max-bytes", type: "integer", default: maxBytes },
    kneeTokens: { flag: "--knee-tokens", type: "integer", default: kneeTokens },
    inputTokens: { flag: "--input-tokens", type: "integer" },
    json,
  },
  "plan-compact": {
    planFile,
    archive: { flag: "--archive", type: "string" },
    dryRun: { flag: "--dry-run", type: "boolean" },
    json,
  },
  "plan-lookup": {
    file: { flag: "--file", type: "string", required: true },
    ref: { flag: "--ref", type: "string", required: true },
    json,
  },
  "plan-ready": {
    file: { flag: "--file", type: "string", required: true },
    statePrefixesJson: { flag: "--state-prefixes-json", type: "string" },
    json,
  },
  "plan-sync": {
    file: { flag: "--file", type: "string", required: true },
    rollback: { flag: "--rollback", type: "boolean" },
    resumeStructured: { flag: "--resume-structured", type: "boolean" },
    json,
  },
  schema: {
    command: { flag: "<cmd>", type: "string", required: true },
    compact: { flag: "--compact", type: "boolean" },
    session: { ...session, required: false },
    dir,
  },
} satisfies Record<string, Readonly<Record<string, ArgFieldSpec>>>;

type Command = keyof typeof commandFields;
type Options = Record<string, string | boolean | undefined>;

function schemaFor(name: string): CommandSchema {
  if (!Object.hasOwn(commandFields, name))
    throw new SessionContextError(`Unknown command "${name}"; run ctx --help or plan --help`);
  return { name, fields: commandFields[name as Command] };
}

function readOptions(schema: CommandSchema, args: string[]) {
  const options = Object.fromEntries(
    Object.values(schema.fields)
      .filter(({ flag }) => flag.startsWith("--"))
      .map(({ flag, type }) => [
        flag.slice(2),
        { type: type === "boolean" ? ("boolean" as const) : ("string" as const) },
      ]),
  );
  const positional = Object.values(schema.fields).find(({ flag }) => flag.startsWith("<"));
  const { values, positionals } = parseArgs({ args, options, allowPositionals: !!positional });
  const operand = positionals[0];
  if (positional && (positionals.length !== 1 || operand === undefined))
    throw new SessionContextError(`Pass exactly one ${positional.flag} argument`);
  return { values, operand };
}

function option(options: Options, key: string): string | undefined {
  const value = options[key];
  return typeof value === "string" ? value : undefined;
}

function integer(value: string | undefined, flag: string, fallback: number): number {
  if (value === undefined) return fallback;
  const number = Number(value);
  if (!pythonRegex("^[0-9]+$").test(value) || !Number.isSafeInteger(number))
    throw new SessionContextError(`--${flag} must be a non-negative safe integer`);
  return number;
}

function contextDir(options: Options): string {
  const state = process.env.XDG_STATE_HOME;
  const root =
    state !== undefined && isAbsolute(state) ? state : join(homedir(), ".local", "state");
  return resolve(
    assertAbsolutePosixPath(
      option(options, "dir") ?? join(root, "agent-orchestration", "sessions"),
      "--dir",
    ),
  );
}

function availableEntries(csv: string) {
  if (csv === "") return [];
  return csv.split(",").map((entry) => {
    const slash = entry.indexOf("/");
    if (slash === -1) throw new SessionContextError("--available expects provider/model entries");
    return { provider: entry.slice(0, slash), model: entry.slice(slash + 1) };
  });
}

function bind(options: Options, directory: string, sessionId: string, now: number) {
  const previous = loadContext(directory, sessionId, now);
  const csv = option(options, "available");
  const context = validateSessionContext({
    ...previous,
    ...Object.fromEntries(
      Object.values(commandFields["ctx-bind"]).flatMap((field: ArgFieldSpec) => {
        const value = option(options, field.flag.slice(2));
        return field.inheritFrom !== undefined &&
          field.inheritFrom !== "available" &&
          value !== undefined
          ? [[field.inheritFrom, value]]
          : [];
      }),
    ),
    sessionId,
    repoDir: option(options, "repo-dir") ?? previous?.repoDir ?? process.cwd(),
    available: csv === undefined ? (previous?.available ?? []) : availableEntries(csv),
    updatedAtMs: now,
    expiresAtMs: now + 1000 * integer(option(options, "ttl-seconds"), "ttl-seconds", ttlSeconds),
  });
  return { context, path: bindContext(directory, context) };
}

function contextCommand(name: Command, options: Options, now: number) {
  const directory = contextDir(options);
  if (name === "ctx-prune") return { pruned: pruneExpiredContexts(directory, now) };
  const id = assertNonEmptyText(option(options, "session"), "--session (required)");
  if (name === "ctx-bind") return bind(options, directory, id, now);
  if (name === "ctx-clear") return { cleared: clearContext(directory, id) };
  return loadContext(directory, id, now);
}

function archivePath(plan: string, requested: string | undefined): string {
  const candidate = requested ?? plan.slice(0, -3) + ".archive.jsonl";
  assertWellFormedNoNul(candidate, "--archive");
  if (
    candidate.trim().length === 0 ||
    candidate.endsWith("/") ||
    [".", ".."].includes(basename(candidate))
  )
    throw new SessionContextError("Pass an archive file path to --archive");
  const path = join(realpathSync(dirname(candidate)), basename(candidate));
  if (path === plan) throw new SessionContextError("--archive must differ from the plan file");
  const target = lstatSync(path, { throwIfNoEntry: false });
  if (target && !target.isFile())
    throw new SessionContextError("--archive must name a regular file or a new file");
  return path;
}

function publishArchive(path: string, jsonl: string): void {
  const staged = join(dirname(path), `.orch-archive-${randomUUID()}.tmp`);
  const fd = openSync(staged, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, jsonl, { flush: true });
    } finally {
      closeSync(fd);
    }
    renameSync(staged, path);
  } finally {
    rmSync(staged, { force: true });
  }
}

async function planCommand(name: Command, operand: string, options: Options) {
  const { buildHandoffCapsule, evaluateContextKnee, planCompaction } =
    await import("./plan-catalog/compaction.ts");
  const { path, state } = await readPlanTable(operand);
  const { hot, archiveCount, archiveJsonl } = planCompaction(state);
  if (name === "plan-compact") {
    const archive = archivePath(path, option(options, "archive"));
    if (options["dry-run"] !== true) publishArchive(archive, archiveJsonl);
    const summary = { archived: archiveCount, kept: Object.keys(hot).length, archivePath: archive };
    if (options.json === true) return canonicalJson(summary) + "\n";
    const prefix = options["dry-run"] === true ? "Dry run. Would archive" : "Archived";
    return `${prefix} ${summary.archived}, kept ${summary.kept}. Archive: ${archive}\n`;
  }
  const capsule = buildHandoffCapsule(hot, {
    maxBytes: integer(option(options, "max-bytes"), "max-bytes", maxBytes),
    archiveCount,
  });
  const input = option(options, "input-tokens");
  const knee = option(options, "knee-tokens");
  if (input === undefined && knee !== undefined)
    throw new SessionContextError("--knee-tokens requires --input-tokens");
  const advisory =
    input === undefined
      ? undefined
      : evaluateContextKnee(
          integer(input, "input-tokens", 0),
          integer(knee, "knee-tokens", kneeTokens),
        );
  if (options.json === true) return canonicalJson({ capsule, advisory }) + "\n";
  if (advisory) console.error(canonicalJson(advisory));
  return capsule;
}

function usage(schema: CommandSchema): string {
  const fields = Object.values(schema.fields).map(({ flag, type, required }) => {
    const argument = flag.startsWith("--") && type !== "boolean" ? `${flag} <${type}>` : flag;
    return required === true ? argument : `[${argument}]`;
  });
  return `Usage: ${schema.name.replace("-", " ")} ${fields.join(" ")} [-h|--help]`;
}

function schemaOutput(operand: string, values: Options, now: number): string {
  const target = schemaFor(operand);
  const sessionId = option(values, "session");
  const directory = contextDir(values);
  const context =
    sessionId === undefined
      ? undefined
      : (loadContext(directory, assertNonEmptyText(sessionId, "--session"), now) ?? undefined);
  const compact = formatCompactSchema(target, context, now);
  return values.compact === true ? compact : JSON.stringify(JSON.parse(compact), null, 2);
}

function commandHelp(schema: CommandSchema): string {
  if (schema.name === "ctx-bind") {
    return (
      usage(schema) +
      "\n--available takes comma-separated provider/model entries. Default TTL: 86400 seconds."
    );
  }
  if (schema.name === "plan-lookup") {
    return (
      usage(schema) +
      "\nReference-style and bracketed shortcut links in PR / issue cells are ignored; use bare refs like owner/repo#42 or inline GitHub URLs."
    );
  }
  if (schema.name === "plan-sync") {
    return (
      usage(schema) +
      "\nProjects <plan>.catalog.sqlite into the Items table; exit 2 when the catalog defers. orch.py writers commit through it when preferences.plans.state is structured."
    );
  }
  if (schema.name === "plan-ready") {
    return (
      usage(schema) +
      "\nPass the data of orch.py item <plan> ready --json (or its state_prefixes map) to match configured state prefixes; the defaults are Python's."
    );
  }
  return usage(schema);
}

function reportError(error: unknown, help: string): number {
  const message = (error instanceof Error ? error.message : String(error))
    .replaceAll("\r", " ")
    .replaceAll("\n", " ");
  console.error(`${message}; action: see ${help}`);
  const invalid = error instanceof SessionContextError || error instanceof RangeError;
  return invalid ||
    (error instanceof Error && "code" in error && String(error.code).startsWith("ERR_PARSE_ARGS"))
    ? 2
    : 1;
}

export async function runCtxCli(group: "ctx" | "plan" | "schema", args: string[]): Promise<number> {
  let help = `${group} --help`;
  try {
    const [action, ...rest] = args;
    if (group !== "schema" && (action === "-h" || action === "--help")) {
      for (const name of Object.keys(commandFields).filter((key) => key.startsWith(group + "-")))
        console.log(commandHelp(schemaFor(name)));
      return 0;
    }
    const name = group === "schema" ? group : `${group}-${action ?? ""}`;
    const schema = schemaFor(name);
    help = `${name.replace("-", " ")} --help`;
    const argv = group === "schema" ? args : rest;
    if (argv.includes("-h") || argv.includes("--help")) {
      console.log(commandHelp(schema));
      return 0;
    }
    const { values, operand } = readOptions(schema, argv);
    const now = Date.now();
    if (group === "ctx") {
      const result = contextCommand(name as Command, values, now);
      console.log(values.json === true ? canonicalJson(result) : JSON.stringify(result, null, 2));
    } else if (name === "plan-lookup") {
      process.stdout.write(await planLookupCommand(values));
    } else if (name === "plan-ready") {
      process.stdout.write(await planReadyCommand(values));
    } else if (name === "plan-sync") {
      process.stdout.write(await planSyncCommand(values));
    } else if (operand !== undefined) {
      if (group === "schema") console.log(schemaOutput(operand, values, now));
      else process.stdout.write(await planCommand(name as Command, operand, values));
    }
    return 0;
  } catch (error) {
    return reportError(error, help);
  }
}
