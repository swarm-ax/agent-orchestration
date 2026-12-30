import { lstatSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

import { assetsPath } from "../../core/entry.ts";
import { parseEntryLine, retention, type Row } from "../../host/ledger.ts";
import { capabilityFailure, probeCapabilityLines } from "../../outcomes/capabilities.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { parseInstant } from "../../supervision/text.ts";
import { ledgerLines, type ReadFailure } from "../ledger/reader.ts";
import { deferNow, finish, guarded, handled, type CommandResult } from "../shared/result.ts";
import {
  commitCapabilityAssets,
  hasFastTierDefault,
  planCapabilityAssets,
} from "./probe-capability-assets.ts";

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
const PYTHON_OPTIONS = [
  ...SWITCHES,
  ...VALUES,
  "--catalog",
  "--init",
  "--provider",
  "--low-threshold",
  "--exhausted-threshold",
  "--available",
  "--fresh",
  "--idempotency-key",
  "--help",
];

function refuseArguments(): never {
  return finish(
    handled(
      2,
      [],
      "error: invalid probe --capabilities arguments\naction: check the arguments and rerun probe --capabilities\n",
    ),
  );
}

function unsupportedFlag(name: string, hasValue: boolean): never {
  if (hasValue && SWITCHES.has(name)) refuseArguments();
  if (
    name === "-h" ||
    (name.startsWith("--") && PYTHON_OPTIONS.some((option) => option.startsWith(name)))
  )
    deferNow("probe option needs argparse or the Python probe");
  return refuseArguments();
}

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
  // Argparse can print help even after an unknown option or positional argument.
  if (
    argv.some((arg) => arg.startsWith("-h") || (arg.startsWith("--h") && "--help".startsWith(arg)))
  )
    deferNow("probe option needs argparse or the Python probe");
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
    if (!VALUES.has(name)) unsupportedFlag(name, cut >= 0);
    const value = cut < 0 ? argv[++i] : token.slice(cut + 1);
    if (cut < 0 && value !== undefined && value.startsWith("-"))
      deferNow("probe value needs argparse");
    if (value === undefined) refuseArguments();
    if ((name === "--assets" || name === "--ledger") && BLANK_PATH.test(value))
      deferNow("probe option needs argparse or the Python probe");
    flags.set(name, value);
  }
  if (!flags.has("--capabilities")) refuseArguments();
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
  assets: string,
): void {
  for (const [override, defaultDir, file, backend] of [
    [env.CODEX_HOME, ".codex", "config.toml", "codex"],
    [env.CLAUDE_CONFIG_DIR, ".claude", "settings.json", "claude"],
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
    if (present && hasFastTierDefault(path, backend, assets))
      deferNow("fast-tier config needs Python");
  }
}

function failLedger(kind: ReadFailure, reason: string, pendingWork: boolean): never {
  if (pendingWork) deferNow(reason);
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

function readEvidence(
  ledger: string,
  useCache: boolean,
  pendingWork: boolean,
  wallClockMs?: number,
): Row[] {
  if (
    useCache &&
    (exists(ledger + ".selection-cache.json") || exists(ledger + ".archives.selection-cache.json"))
  )
    deferNow("cached capability evidence needs Python");
  const keep = retention();
  const rows: Row[] = [];
  for (const { text } of ledgerLines(ledger, {
    stable: true,
    fail: (kind, reason) => failLedger(kind, reason, pendingWork),
  })) {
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

/** Capability evidence and provably missing accounts, without sampling or editing assets. */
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
    const assets = fileArg(cwd, givenAssets ?? assetsPath(env, home ?? ""));
    checkFastTierConfig(cwd, home, env, assets);
    const beside = dirname(resolve(assets));
    const full = flags.has("--full");
    const clock = { raw: flags.get("--now"), ms: (asOf ?? now * 1000) / 1000 };
    const plan = planCapabilityAssets(assets, env, clock, full, home);
    const givenLedger = flags.get("--ledger");
    const ledger =
      givenLedger === undefined ? join(beside, "ledger.jsonl") : fileArg(cwd, givenLedger);
    const rows = readEvidence(
      ledger,
      env.AO_LEDGER_CACHE !== "0",
      plan.count > 0 || plan.bytes !== undefined,
      asOf === undefined ? now : undefined,
    );
    const lines = probeCapabilityLines(rows, {
      asOf: asOf ?? now * 1000,
      full,
    });
    const n = plan.count;
    const action = n
      ? `action: probed ${n} provider(s) (${n} unverified); run select to apply them`
      : ACTION;
    return commitCapabilityAssets(assets, plan, argv, [...plan.messages, ...lines, action]);
  });
}
