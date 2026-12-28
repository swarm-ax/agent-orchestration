import { lstatSync, mkdirSync, readdirSync } from "node:fs";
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
import { holdLockDb } from "../shared/lock-db.ts";
import { isAbsent, realPathOf } from "../shared/sandbox.ts";
import { requirePlainAssets, requirePlainPolicy } from "./deferred-guards.ts";
import { get, openRetro, parseRows, readLedger, type Row } from "./ledger.ts";

const PLAIN_REPO = pythonRegex(String.raw`^[A-Za-z0-9][A-Za-z0-9._-]{0,79}\Z`);

const STEERING = pythonRegex(
  String.raw`^(?:AO_|ORCH_|GIT_(?!EDITOR\Z)|AGENT_ORCHESTRATION_(?!ASSETS\Z))`,
);
const DISPATCH_EVENTS = new Set(["dispatch", "dispatch-exempt", "dispatch-hold"]);
const UNSAFE_REF = pythonRegex(String.raw`[^A-Za-z0-9._#:-]+`);
const EDGE_DASH = pythonRegex(String.raw`^-+|-+\Z`);
const NAIVE_TS = pythonRegex(String.raw`^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\Z`);
const DIGIT = pythonRegex(String.raw`^[0-9]`);
const RETRO_START_TIMEOUT_MS = 6 * 3_600_000;
const RESTORE = "action: restore access to the retro ledger and rerun retro-check";
const RELEASE_MISSING =
  "action: pass the reservation's --dispatch ref and its --claim if it has one";

const REPORT_SPEC: Spec = {
  command: "retro-check",
  usageTail: " (scale: --full --help)",
  valued: { "--repo": null },
  switches: [],
  required: ["--repo"],
  exclusive: [],
};

const RELEASE_SPEC: Spec = {
  command: "retro-check",
  usageTail: " (scale: --full --help)",
  valued: { "--repo": null, "--dispatch": null, "--claim": null, "--signature": null },
  switches: ["--release"],
  required: ["--repo"],
  exclusive: [],
};

function requireNoSteering(env: RetroEnv): void {
  if (Object.keys(env.env ?? {}).some((key) => STEERING.test(key))) deferNow("steering variable");
}

function cleanRef(ref: string): string {
  const joined = ref.split(UNSAFE_REF).join("-");
  return joined.split(EDGE_DASH).join("").slice(0, 64) || "item";
}

function resolveAssets(env: RetroEnv): string {
  if (env.assetsPath === "" || env.assetsPath.startsWith("~"))
    deferNow("assets path needs expansion");
  return resolve(env.cwd, env.assetsPath);
}

function requireCleanArchives(dir: string, blocked: ReadonlySet<string>): string[] {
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
  for (const row of rows) {
    if (get(row, "repo") === repo && get(row, "event") === "dispatch-exempt")
      deferNow("exempt dispatches present");
  }
  const marker = openRetro(rows, repo);
  if (marker === undefined) deferNow("no open retro");
  const stamp = get(marker, "ts");
  if (typeof stamp !== "string" || !DIGIT.test(stamp)) deferNow("retro start timestamp");
  const started = Date.parse(flagStamp(NAIVE_TS.test(stamp) ? stamp + "Z" : stamp));
  if (Number.isNaN(started) || Date.now() - started >= RETRO_START_TIMEOUT_MS)
    deferNow("retro start is not live");
  return handled(0, [`action: retro already running (started ${formatStarted(stamp)})`]);
}

function hasMatchingReservation(
  rows: readonly Row[],
  repo: string,
  ref: string,
  claim: string | undefined,
  signature: string | undefined,
): boolean {
  for (const row of rows) {
    if (get(row, "repo") !== repo) continue;
    const event = get(row, "event");
    if (typeof event !== "string" || !DISPATCH_EVENTS.has(event)) continue;
    if (get(row, "reservation_state") === undefined) continue;
    if (get(row, "ref") !== ref) continue;
    if (get(row, "claim") !== claim) continue;
    if (signature !== undefined && get(row, "signature") !== signature) continue;
    return true;
  }
  return false;
}

function runReleaseMissing(argv: readonly string[], env: RetroEnv): RetroCommandResult {
  const flags = parseFlags(RELEASE_SPEC, argv);
  const dispatch = flagText(flags, "--dispatch");
  if (dispatch === undefined || !flags.has("--release")) deferNow("not a dispatch release");
  if (dispatch.includes("/")) deferNow("dispatch ref contains path separator");
  const claim = flagText(flags, "--claim");
  if (claim === undefined) deferNow("claim omitted");
  requireNoSteering(env);
  const repo = flagText(flags, "--repo") ?? "";
  if (!PLAIN_REPO.test(repo)) deferNow("repository name needs normalising");
  const assetsPath = resolveAssets(env);
  requirePlainAssets(assetsPath, repo);
  requirePlainPolicy(resolve(env.cwd), env.env);
  const dir = dirname(assetsPath);
  const archivesBefore = requireCleanArchives(dir, DISPATCH_EVENTS);
  const ledger = join(dir, "ledger.jsonl");
  const ref = cleanRef(dispatch);
  const signature = flagText(flags, "--signature");
  const before = readLedger(ledger);
  if (before === undefined) deferNow("ledger absent");
  if (hasMatchingReservation(parseRows(before), repo, ref, claim, signature))
    deferNow("matching reservation exists");
  let lock: ReturnType<typeof holdLockDb>;
  try {
    mkdirSync(dir, { recursive: true });
    lock = holdLockDb(realPathOf(ledger) + ".retro.lock.sqlite");
  } catch {
    return handled(1, [RESTORE]);
  }
  try {
    const archivesAfter = requireCleanArchives(dir, DISPATCH_EVENTS);
    if (
      archivesAfter.length !== archivesBefore.length ||
      archivesAfter.some((name, i) => name !== archivesBefore[i])
    )
      deferNow("ledger rotated under lock");
    const after = readLedger(ledger);
    if (after === undefined) return handled(1, [RELEASE_MISSING]);
    if (hasMatchingReservation(parseRows(after), repo, ref, claim, signature))
      deferNow("reservation appeared under lock");
    return handled(1, [RELEASE_MISSING]);
  } finally {
    lock.release();
  }
}

export function runDeferredRetroCheck(argv: readonly string[], env: RetroEnv): RetroCommandResult {
  if (argv.includes("--dispatch") && argv.includes("--release"))
    return guarded(() => runReleaseMissing(argv, env));
  return guarded(() => runLiveReport(argv, env));
}
