// Native `status` command writer over K2a transaction and K2b line-editing primitives (#618).
import { homedir } from "node:os";

import { assetsPath, preference } from "../../core/assets.ts";
import { splitLines, strip } from "../../core/yaml.ts";
import { usageError } from "../shared/argv.ts";
import {
  deferNow,
  deferralReason,
  finish,
  guarded,
  handled,
  type CommandResult,
} from "../shared/result.ts";
import { AssetsContentionError, AssetsTargetError, quoteSingleLine } from "./lock.ts";
import { editProviderLines, finalizeAssetsText, prepareAssetsLines } from "./provider-edit.ts";
import { statusAssetsReader } from "./status-assets.ts";
import { formatStatusNow } from "./status-now.ts";
import {
  editAssetsTransaction,
  nodeAssetsFileOps,
  resolveAssetsTarget,
  type AssetsFileOps,
  type AssetsHooks,
  type AssetsTransactionOptions,
} from "./transaction.ts";

export { formatStatusNow } from "./status-now.ts";

export type StatusCommandOptions = {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly home?: string;
  readonly rerunArgv?: readonly string[];
  readonly wait?: NonNullable<AssetsTransactionOptions["wait"]>;
  readonly nowMs?: () => number;
  readonly ops?: Partial<AssetsFileOps>;
  readonly hooks?: AssetsHooks;
};

type ParsedStatus = {
  readonly provider: string;
  readonly state: "ok" | "low";
  readonly assets: string | undefined;
  readonly now: string | undefined;
};

const CLEAR_ON_OK: readonly string[] = ["exhausted_until", "status_note", "unparsed"];
const NO_CLEAR: readonly string[] = [];
const VALUED_FLAGS = new Set(["--assets", "--now", "--catalog"]);
const UTF8_STRICT = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function readStatusFlag(
  argv: readonly string[],
  index: number,
  flags: Map<string, string>,
): number {
  const token = argv[index] ?? "";
  const cut = token.indexOf("=");
  const name = cut < 0 ? token : token.slice(0, cut);
  if (!VALUED_FLAGS.has(name)) deferNow("flag needs argparse");
  if (flags.has(name)) deferNow("repeated flag");
  const value = cut < 0 ? argv[index + 1] : token.slice(cut + 1);
  if (value === undefined || value.startsWith("-")) deferNow("flag value needs argparse");
  if ((name === "--assets" || name === "--catalog") && strip(value) === "")
    deferNow("empty path option");
  flags.set(name, value);
  return cut < 0 ? index + 1 : index;
}

function parseStatusArgv(argv: readonly string[]): ParsedStatus {
  const flags = new Map<string, string>();
  const positionals: string[] = [];
  let sawFull = false;
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i] ?? "";
    if (token === "--") deferNow("-- needs argparse");
    if (token === "--full") {
      if (sawFull) deferNow("repeated flag");
      sawFull = true;
    } else if (token.startsWith("-")) {
      i = readStatusFlag(argv, i, flags);
    } else {
      positionals.push(token);
    }
  }
  if (positionals.length < 2) {
    const missing = positionals.length === 0 ? "provider, state" : "state";
    finish(
      handled(2, [], usageError("status", "", `the following arguments are required: ${missing}`)),
    );
  }
  if (positionals.length > 2) deferNow("unexpected positional arguments");
  const provider = positionals[0] ?? "";
  const state = positionals[1] ?? "";
  if (state !== "ok" && state !== "low") deferNow("invalid status state choice");
  return { provider, state, assets: flags.get("--assets"), now: flags.get("--now") };
}

function decodeUtf8(bytes: Buffer): string {
  try {
    return UTF8_STRICT.decode(bytes);
  } catch {
    deferNow("assets are not valid UTF-8");
  }
}

function applyStatusTransform(
  bytes: Buffer,
  exists: boolean,
  parsed: ParsedStatus,
  nowIso: string,
  readAssets: ReturnType<typeof statusAssetsReader>,
): { next: Buffer | undefined; durability: boolean } {
  const originalText = exists ? decodeUtf8(bytes) : undefined;
  const assets = readAssets(originalText ?? "");
  const original = originalText === undefined ? [] : splitLines(originalText);
  const base = prepareAssetsLines(originalText, nowIso);
  const clearKeys = parsed.state === "ok" ? CLEAR_ON_OK : NO_CLEAR;
  const next = editProviderLines(
    base,
    parsed.provider,
    { status: parsed.state },
    nowIso,
    clearKeys,
    // Python resolves over the prepared lines, which may gain `providers:`.
    readAssets(base.join("\n")),
  );
  const rendered = finalizeAssetsText(original, next);
  return {
    next: rendered === undefined ? undefined : Buffer.from(rendered, "utf8"),
    durability: preference(assets, "daemon.durability") === "on",
  };
}

function preflightTarget(
  targetArg: string,
  parsed: ParsedStatus,
  nowIso: string,
  ops: AssetsFileOps,
  readAssets: ReturnType<typeof statusAssetsReader>,
): boolean {
  let realPath: string;
  try {
    realPath = resolveAssetsTarget(targetArg, ops);
  } catch {
    deferNow("assets target error");
  }
  let snapshot: ReturnType<AssetsFileOps["readFile"]>;
  try {
    snapshot = ops.readFile(realPath);
  } catch {
    deferNow("assets target unreadable");
  }
  return applyStatusTransform(
    snapshot?.bytes ?? Buffer.alloc(0),
    snapshot !== undefined,
    parsed,
    nowIso,
    readAssets,
  ).durability;
}

/** A writer's answer once it may no longer defer: it already holds lock K. */
const assetsChangedAction = (argv: readonly string[]): string =>
  `action: assets changed during write; rerun ${argv.map(quoteSingleLine).join(" ")}`;

export function statusLockTimeoutMs(value: string | undefined): number | undefined {
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds <= 0) return undefined;
  const timeout = Math.round(seconds * 1000);
  return Number.isSafeInteger(timeout) && timeout > 0 ? timeout : undefined;
}

/** Run native `status <provider> ok|low` over K2a transaction and K2b line edits. */
export function runStatusCommand(
  argv: readonly string[],
  options?: StatusCommandOptions,
): CommandResult {
  return guarded(() => {
    const env = options?.env ?? process.env;
    const home = options?.home ?? env.HOME ?? homedir();
    const parsed = parseStatusArgv(argv);
    const nowIso = formatStatusNow(parsed.now, env);
    const ops: AssetsFileOps = { ...nodeAssetsFileOps(), ...options?.ops };
    const targetArg = parsed.assets ?? assetsPath(env, home);
    const readAssets = statusAssetsReader(env);
    const durability = preflightTarget(targetArg, parsed, nowIso, ops, readAssets);
    const rerunArgv = options?.rerunArgv ?? ["orch.py", "status", ...argv];
    try {
      editAssetsTransaction(
        targetArg,
        ({ bytes, exists }) => applyStatusTransform(bytes, exists, parsed, nowIso, readAssets).next,
        {
          argv: rerunArgv,
          create: true,
          durability,
          ops,
          ...(options?.wait === undefined ? {} : { wait: options.wait }),
          ...(options?.nowMs === undefined ? {} : { nowMs: options.nowMs }),
          ...(options?.hooks === undefined ? {} : { hooks: options.hooks }),
        },
      );
    } catch (error) {
      if (error instanceof AssetsContentionError) return handled(1, [error.actionLine]);
      if (error instanceof AssetsTargetError) deferNow(error.message);
      // Only the transform defers here, under lock K.
      if (deferralReason(error) !== undefined) return handled(1, [assetsChangedAction(rerunArgv)]);
      throw error;
    }
    return handled(0, [`ok: ${parsed.provider}: ${parsed.state}`]);
  });
}
