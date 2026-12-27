// Native `status` command writer over K2a transaction and K2b line-editing primitives (#618).
import { homedir } from "node:os";

import { assetsPath, preference } from "../../core/assets.ts";
import { splitLines, strip } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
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
import {
  editAssetsTransaction,
  nodeAssetsFileOps,
  resolveAssetsTarget,
  type AssetsFileOps,
  type AssetsHooks,
  type AssetsTransactionOptions,
} from "./transaction.ts";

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
const DATE_ONLY = pythonRegex(String.raw`^([0-9]{4})-([0-9]{2})-([0-9]{2})\Z`);
const ISO_TIME = pythonRegex(
  String.raw`^([0-9]{4})-([0-9]{2})-([0-9]{2})[T ]([0-9]{2}):([0-9]{2})(?::([0-9]{2})(?:\.([0-9]{3}|[0-9]{6}))?)?(?:([+-])([0-9]{2}):([0-9]{2}))?\Z`,
);
const UTF8_STRICT = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

const pad2 = (n: number): string => String(n).padStart(2, "0");

function localOffsetAt(at: Date): string {
  const mins = -at.getTimezoneOffset();
  const sign = mins < 0 ? "-" : "+";
  const abs = Math.abs(mins);
  return `${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`;
}

function validDateTime(
  y: number,
  mo: number,
  d: number,
  h: number,
  mi: number,
  s: number,
): boolean {
  if (y < 1000 || y > 9999 || mo < 1 || mo > 12 || d < 1 || d > 31) return false;
  if (h < 0 || h > 23 || mi < 0 || mi > 59 || s < 0 || s > 59) return false;
  const check = new Date(Date.UTC(y, mo - 1, d, h, mi, s));
  return (
    check.getUTCFullYear() === y &&
    check.getUTCMonth() + 1 === mo &&
    check.getUTCDate() === d &&
    check.getUTCHours() === h &&
    check.getUTCMinutes() === mi &&
    check.getUTCSeconds() === s
  );
}

function currentLocalIso(env: Readonly<Record<string, string | undefined>>): string {
  if (env.TZ !== process.env.TZ) deferNow("caller TZ differs from process TZ");
  const at = new Date();
  return (
    `${at.getFullYear()}-${pad2(at.getMonth() + 1)}-${pad2(at.getDate())}` +
    `T${pad2(at.getHours())}:${pad2(at.getMinutes())}:${pad2(at.getSeconds())}${localOffsetAt(at)}`
  );
}

function resolveNowOffset(
  m: RegExpExecArray,
  env: Readonly<Record<string, string | undefined>>,
): string {
  if (m[8] !== undefined && m[9] !== undefined && m[10] !== undefined) {
    const [oh, om] = [Number(m[9]), Number(m[10])];
    if (oh > 23 || om > 59) deferNow("--now has invalid offset");
    const sign = oh === 0 && om === 0 ? "+" : m[8];
    return `${sign}${m[9]}:${m[10]}`;
  }
  if (m[8] === undefined && m[9] === undefined && m[10] === undefined) {
    if (env.TZ !== process.env.TZ) deferNow("caller TZ differs from process TZ");
    return localOffsetAt(new Date());
  }
  deferNow("--now needs the oracle");
}

export function formatStatusNow(
  rawNow: string | undefined,
  env: Readonly<Record<string, string | undefined>>,
): string {
  const trimmed = rawNow === undefined ? "" : strip(rawNow);
  if (trimmed === "") return currentLocalIso(env);
  const text = trimmed.endsWith("Z") ? `${trimmed.slice(0, -1)}+00:00` : trimmed;
  const dateOnly = DATE_ONLY.exec(text);
  if (dateOnly !== null) {
    const [y, mo, d] = [Number(dateOnly[1]), Number(dateOnly[2]), Number(dateOnly[3])];
    if (!validDateTime(y, mo, d, 23, 59, 59)) deferNow("--now is not a valid date");
    if (env.TZ !== process.env.TZ) deferNow("caller TZ differs from process TZ");
    const offset = localOffsetAt(new Date());
    return `${dateOnly[1]}-${dateOnly[2]}-${dateOnly[3]}T23:59:59${offset}`;
  }
  const m = ISO_TIME.exec(text);
  if (m === null) deferNow("--now needs the oracle");
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const [h, mi, s] = [Number(m[4]), Number(m[5]), Number(m[6] ?? "0")];
  if (!validDateTime(y, mo, d, h, mi, s)) deferNow("--now is not a valid time");
  return `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${pad2(s)}${resolveNowOffset(m, env)}`;
}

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
export const assetsChangedAction = (argv: readonly string[]): string =>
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
