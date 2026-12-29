import { lstatSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { flagText, parseFlags, type Spec } from "../../commands-retro/argv.ts";
import {
  deferNow,
  guarded,
  handled,
  type RetroCommandResult,
  type RetroEnv,
} from "../../commands-retro/types.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { flagStamp } from "../ledger/clock.ts";
import { isAbsent } from "../shared/sandbox.ts";
import { hasSteeringEnv, requirePlainAssets, requirePlainPolicy } from "./deferred-guards.ts";
import { active, at, snapshot } from "./dispatch-decide.ts";
import { get, openRetro, parseRows, readLedger, type Row } from "./ledger.ts";

export const PLAIN_REPO = pythonRegex(String.raw`^[A-Za-z0-9][A-Za-z0-9._-]{0,79}\Z`);

const DISPATCH_EVENTS = new Set(["dispatch", "dispatch-exempt", "dispatch-hold"]);
const UNSAFE_REF = pythonRegex(String.raw`[^A-Za-z0-9._#:-]+`);
const EDGE_DASH = pythonRegex(String.raw`^-+|-+\Z`);
const NAIVE_TS = pythonRegex(String.raw`^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\Z`);
const DIGIT = pythonRegex(String.raw`^[0-9]`);
const DAY_MS = 86_400_000;
const RETRO_START_TIMEOUT_MS = 6 * 3_600_000;

const REPORT_SPEC: Spec = {
  command: "retro-check",
  usageTail: " (scale: --full --help)",
  valued: { "--repo": null, "--now": null },
  switches: [],
  required: ["--repo"],
  exclusive: [],
};

function requireNoSteering(env: RetroEnv): void {
  if (hasSteeringEnv(env.env)) deferNow("steering variable");
}

export function cleanRef(ref: string): string {
  const joined = ref.split(UNSAFE_REF).join("-");
  return joined.split(EDGE_DASH).join("").slice(0, 64) || "item";
}

export function resolveAssets(env: RetroEnv): string {
  if (env.assetsPath === "" || env.assetsPath.startsWith("~"))
    deferNow("assets path needs expansion");
  return resolve(env.cwd, env.assetsPath);
}

export function requireCleanArchives(dir: string, blocked: ReadonlySet<string>): string[] {
  if (isAbsent(dir) || !lstatSync(dir).isDirectory()) return [];
  const archives: string[] = [];
  for (const name of readdirSync(dir)) {
    if (
      name.startsWith("ledger.jsonl.rollup") ||
      name.startsWith("ledger.jsonl.usage.jsonl") ||
      name === "ledger.jsonl.order"
    )
      deferNow("ledger has rollup, usage, or order segment");
    if (!name.startsWith("ledger.jsonl.archive-")) continue;
    archives.push(name);
    const text = readLedger(join(dir, name));
    if (text === undefined) continue;
    for (const row of parseRows(text)) {
      const event = get(row, "event");
      if (typeof event === "string" && blocked.has(event))
        deferNow("archive contains relevant retro event");
    }
  }
  return archives.sort();
}

function formatStarted(stamp: string): string {
  const iso = NAIVE_TS.test(stamp) ? stamp + "+00:00" : stamp;
  const parsed = Date.parse(flagStamp(iso));
  if (Number.isNaN(parsed)) deferNow("retro start timestamp needs Python");
  if (iso.endsWith("Z")) return iso.slice(0, -1) + "+00:00";
  if (iso.endsWith("-00:00")) return iso.slice(0, -6) + "+00:00";
  return iso;
}

function exemptDispatchCount(rows: readonly Row[], repo: string, now: number): number {
  const events = rows.filter(
    (row) =>
      get(row, "repo") === repo &&
      typeof get(row, "event") === "string" &&
      DISPATCH_EVENTS.has(String(get(row, "event"))) &&
      typeof get(row, "ref") === "string",
  );
  const latest = snapshot(events, now);
  const exempt = new Set<string>();
  for (const row of events) {
    const stamp = at(row.ts);
    if (
      row.event === "dispatch-exempt" &&
      !Object.hasOwn(row, "reservation_state") &&
      stamp !== undefined &&
      stamp <= now &&
      now - stamp < DAY_MS
    ) {
      exempt.add(String(row.ref));
    }
  }
  latest.forEach((row) => {
    if (
      row.event === "dispatch-exempt" &&
      row.reservation_state === "confirmed" &&
      active(row, now)
    ) {
      exempt.add(String(row.ref));
    }
  });
  return exempt.size;
}

function nowFromFlags(flags: ReturnType<typeof parseFlags>): number {
  const raw = flagText(flags, "--now");
  if (raw === undefined) return Date.now();
  const parsed = Date.parse(flagStamp(raw));
  if (Number.isNaN(parsed)) deferNow("timestamp needs Python");
  return parsed;
}

function runLiveReport(argv: readonly string[], env: RetroEnv): RetroCommandResult {
  const flags = parseFlags(REPORT_SPEC, argv);
  requireNoSteering(env);
  if ((env.env ?? {}).TZ !== process.env.TZ) deferNow("TZ differs");
  const repo = flagText(flags, "--repo") ?? "";
  if (!PLAIN_REPO.test(repo)) deferNow("repository name needs normalising");
  const assetsPath = resolveAssets(env);
  requirePlainAssets(assetsPath, repo);
  requirePlainPolicy(resolve(env.cwd), env.env);
  const dir = dirname(assetsPath);
  requireCleanArchives(dir, new Set(["retro", "dispatch-exempt"]));
  const text = readLedger(join(dir, "ledger.jsonl"));
  if (text === undefined) deferNow("ledger absent");
  const rows = parseRows(text);
  const marker = openRetro(rows, repo);
  if (marker === undefined) deferNow("no open retro");
  const stamp = get(marker, "ts");
  if (typeof stamp !== "string" || !DIGIT.test(stamp)) deferNow("retro start timestamp");
  const now = nowFromFlags(flags);
  const started = Date.parse(flagStamp(NAIVE_TS.test(stamp) ? stamp + "Z" : stamp));
  if (Number.isNaN(started) || now - started >= RETRO_START_TIMEOUT_MS)
    deferNow("retro start is not live");
  const exempt = exemptDispatchCount(rows, repo, now);
  const lines = exempt > 0 ? [`exempt dispatches: ${exempt} in the last 24 h`] : [];
  lines.push(`action: retro already running (started ${formatStarted(stamp)})`);
  return handled(0, lines);
}

export function runDeferredRetroCheck(argv: readonly string[], env: RetroEnv): RetroCommandResult {
  return guarded(() => runLiveReport(argv, env));
}
