import { accessSync, closeSync, constants, lstatSync, readSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

import { assetsPath, preference, type YamlMap } from "../../core/entry.ts";
import { parseEntryLine, retention, type Row } from "../../host/ledger.ts";
import { capabilityFailure, probeCapabilityLines } from "../../outcomes/capabilities.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { parseInstant } from "../../supervision/text.ts";
import { ledgerLines, openSegment, type ReadFailure } from "../ledger/reader.ts";
import { deferNow, finish, guarded, handled, type CommandResult } from "../shared/result.ts";
import { admitAssetsMapping } from "./admit.ts";

export type ProbeCapabilitiesOptions = {
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly home?: string;
};

const ACTION = "action: no provider was probed; run select to apply them";
const LEDGER_ADVISORY =
  "advisory: restore read access to the ledger and rerun probe --capabilities";
const SWITCHES = new Set(["--capabilities", "--full"]);
const VALUES = new Set(["--assets", "--ledger", "--now"]);
const LIVE_IDS = new Set(["antigravity", "claude", "codex"]);
const MAX_ASSETS_BYTES = 1024 * 1024;
const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const exists = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false }) !== undefined;
const nonempty = (value: string | undefined): string | undefined =>
  value === "" ? undefined : value;
const TIME_WHITESPACE = pythonRegex(String.raw`^[\x09-\x0d ]*([^\r\n]*?)[\x09-\x0d ]*\Z`);
const BLANK_PATH = pythonRegex(String.raw`^\s*\Z`);

const DATE = pythonRegex(String.raw`^[0-9]{4}-[0-9]{2}-[0-9]{2}\Z`);
const TIME = pythonRegex(
  String.raw`^[0-9]{4}-[0-9]{2}-[0-9]{2}[T ](?:[01][0-9]|2[0-3]):[0-5][0-9](?::[0-5][0-9](?:\.[0-9]{1,6})?)?(?:Z|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])?\Z`,
);

function parseFlags(argv: readonly string[]): Map<string, string> {
  const flags = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i] ?? "";
    const cut = token.indexOf("=");
    const name = cut < 0 ? token : token.slice(0, cut);
    if (flags.has(name)) deferNow("repeated flag needs argparse");
    if (cut < 0 && SWITCHES.has(name)) {
      flags.set(name, "");
      continue;
    }
    if (!VALUES.has(name)) deferNow("probe option needs argparse or the Python probe");
    const value = cut < 0 ? argv[++i] : token.slice(cut + 1);
    if (value === undefined || (cut < 0 && value.startsWith("-")))
      deferNow("probe value needs argparse");
    if ((name === "--assets" || name === "--ledger") && BLANK_PATH.test(value))
      deferNow("empty path option");
    flags.set(name, value);
  }
  if (!flags.has("--capabilities")) deferNow("probe needs --capabilities");
  return flags;
}

function cutoff(
  raw: string | undefined,
  env: NonNullable<ProbeCapabilitiesOptions["env"]>,
  now: number,
): number | undefined {
  const value = TIME_WHITESPACE.exec(raw ?? "")?.[1];
  if (value === undefined) deferNow("--now needs Python");
  if (value === "") return undefined;
  const stamp = DATE.test(value) ? value + "T23:59:59" : value;
  const instant = TIME.test(stamp) ? parseInstant(stamp) : undefined;
  if (instant === undefined || !Number.isSafeInteger(instant.micros))
    deferNow("--now needs Python");
  if (instant.offset || env.TZ === "UTC" || env.TZ === "Etc/UTC") return instant.micros;
  if (env.TZ !== process.env.TZ) deferNow("caller TZ differs from process TZ");
  return instant.micros + new Date(now).getTimezoneOffset() * 60_000_000;
}

function fileArg(cwd: string, given: string): string {
  // Node's folder and basename helpers normalize some spellings that the OS resolves component by component.
  if (!isAbsolute(cwd) || given.startsWith("//") || given.endsWith("/") || given.includes("\ufffd"))
    deferNow("probe path needs Python");
  if (given.split("/").includes("..") || given === "." || given.endsWith("/."))
    deferNow("probe path needs Python path resolution");
  return isAbsolute(given) ? given : `${cwd}/${given}`;
}

function checkFastTierConfig(
  cwd: string,
  home: string | undefined,
  env: NonNullable<ProbeCapabilitiesOptions["env"]>,
): void {
  for (const [override, defaultDir, file] of [
    [env.CODEX_HOME, ".codex", "config.toml"],
    [env.CLAUDE_CONFIG_DIR, ".claude", "settings.json"],
  ] as const) {
    const configured = nonempty(override);
    if (configured === undefined && home === undefined) deferNow("fast-tier config needs HOME");
    const dir = configured ?? `${home ?? ""}/${defaultDir}`;
    if (dir.startsWith("~") || dir.split("/").includes(".."))
      deferNow("fast-tier config path needs Python resolution");
    const path = `${isAbsolute(dir) ? dir : `${cwd}/${dir}`}/${file}`;
    let present: boolean;
    try {
      present = exists(path);
    } catch {
      deferNow("fast-tier config access needs Python");
    }
    if (present) deferNow("fast-tier config needs Python");
  }
}

function checkManualProviders(assets: YamlMap): void {
  const providers = assets.get("providers");
  if (!Array.isArray(providers)) return;
  for (const pool of providers) {
    if (!(pool instanceof Map)) deferNow("provider layout needs Python");
    const id = pool.get("id");
    if (typeof id !== "string" || LIVE_IDS.has(id.toLowerCase()) || pool.has("probe"))
      deferNow("provider sampling needs Python");
    if (pool.has("groups") || pool.get("status") === "exhausted")
      deferNow("provider quota refresh needs Python");
  }
}

function readAssets(path: string): string {
  const segment = openSegment(path, (_kind, reason) => deferNow(reason));
  if (segment === undefined) deferNow("probe needs an existing plain assets file");
  const { fd, stat } = segment;
  try {
    if (stat.size > MAX_ASSETS_BYTES) deferNow("assets are too large for native probe");
    const bytes = Buffer.alloc(stat.size + 1);
    const size = readSync(fd, bytes, 0, bytes.length, null);
    if (size !== stat.size) deferNow("assets changed during the probe");
    return UTF8.decode(bytes.subarray(0, size));
  } finally {
    closeSync(fd);
  }
}

const hasEntries = (value: unknown): boolean =>
  value !== undefined && value !== null && !(Array.isArray(value) && value.length === 0);

function checkAssets(path: string, beside: string): void {
  const text = readAssets(path);
  const assets = admitAssetsMapping(text);
  if (!text.split("\n").some((line) => line.startsWith("providers:")))
    deferNow("initializing probe assets needs Python");
  checkManualProviders(assets);
  if (
    hasEntries(assets.get("followups")) ||
    hasEntries(preference(assets, "approved_fast")) ||
    hasEntries(preference(assets, "approved_emergency"))
  )
    deferNow("probe follow-ups or approvals need Python");
  const layout = preference(assets, "ledger.layout");
  if (layout !== undefined && layout !== "single") deferNow("ledger layout needs Python");
  if (exists(join(beside, "catalog.local.yaml"))) deferNow("local catalog needs Python");
  const lock = path + ".lock";
  const lockInfo = lstatSync(lock, { throwIfNoEntry: false });
  if (lockInfo !== undefined && !lockInfo.isFile()) deferNow("assets lock needs Python");
  accessSync(lockInfo === undefined ? dirname(path) : lock, constants.W_OK);
}

function failLedger(kind: ReadFailure, reason: string): never {
  if (kind === "encoding" || kind === "access" || kind === "unreachable")
    return finish(handled(0, [LEDGER_ADVISORY, ACTION]));
  return deferNow(reason);
}

function checkEvidenceTime(row: Row, wallClockMs: number | undefined): void {
  const time = row.ts;
  if (typeof time !== "string") return;
  if (!TIME.test(time) && !DATE.test(time)) deferNow("ledger evidence timestamp needs Python");
  const stamp = parseInstant(time);
  if (stamp === undefined || !Number.isSafeInteger(stamp.micros))
    deferNow("ledger evidence timestamp needs Python");
  if (wallClockMs === Math.floor(stamp.micros / 1000))
    deferNow("ledger evidence is within the wall clock's current millisecond");
}

function readEvidence(ledger: string, useCache: boolean, wallClockMs?: number): Row[] {
  if (
    useCache &&
    (exists(ledger + ".selection-cache.json") || exists(ledger + ".archives.selection-cache.json"))
  )
    deferNow("cached capability evidence needs Python");
  const keep = retention();
  const rows: Row[] = [];
  for (const { text } of ledgerLines(ledger, { stable: true, fail: failLedger })) {
    const row = parseEntryLine(text, true);
    if (row === undefined) continue;
    if (row.event !== "dispatch-check") {
      // The Python ranking summary retains only attributable negative failure and friction rows.
      if ((row.event !== "failure" && row.event !== "friction") || !capabilityFailure(row))
        continue;
    }
    keep(text.length);
    checkEvidenceTime(row, wallClockMs);
    rows.push(row);
  }
  return rows;
}

/** Read-only probe runner for the scope where the Python command has no provider or assets updates. */
export function runProbeCapabilities(
  argv: readonly string[],
  options?: ProbeCapabilitiesOptions,
): CommandResult {
  return guarded(() => {
    const env = options?.env ?? process.env;
    const cwd = options?.cwd ?? process.cwd();
    const flags = parseFlags(argv);
    const now = Date.now();
    const asOf = cutoff(flags.get("--now"), env, now);
    const home = nonempty(options?.home ?? env.HOME);
    const givenAssets = flags.get("--assets") ?? nonempty(env.AGENT_ORCHESTRATION_ASSETS);
    if (givenAssets === undefined && home === undefined) deferNow("default assets need HOME");
    checkFastTierConfig(cwd, home, env);
    const assets = fileArg(cwd, givenAssets ?? assetsPath(env, home ?? ""));
    const beside = dirname(resolve(assets));
    checkAssets(assets, beside);
    const givenLedger = flags.get("--ledger");
    const ledger =
      givenLedger === undefined ? join(beside, "ledger.jsonl") : fileArg(cwd, givenLedger);
    const rows = readEvidence(
      ledger,
      env.AO_LEDGER_CACHE !== "0",
      asOf === undefined ? now : undefined,
    );
    const lines = probeCapabilityLines(rows, {
      asOf: asOf ?? now * 1000,
      full: flags.has("--full"),
    });
    return handled(0, [...lines, ACTION]);
  });
}
