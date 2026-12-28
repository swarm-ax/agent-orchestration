import { lstatSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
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
import { selectedPolicy } from "../review/round-policy.ts";
import { holdLockDb } from "../shared/lock-db.ts";
import { isAbsent, realPathOf } from "../shared/sandbox.ts";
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

/** Reject assets files that configure retro, evidence sinks, or alias `repo`. */
function requirePlainAssets(assetsPath: string, repo: string): void {
  if (isAbsent(assetsPath)) return;
  if (!lstatSync(assetsPath).isFile()) deferNow("assets is not a regular file");
  const text = readFileSync(assetsPath, "utf8");
  if (
    text.includes("retro:") ||
    text.includes("retro.") ||
    text.includes("evidence:") ||
    text.includes("evidence_sink")
  )
    deferNow("assets configures retro or evidence");
  if (text.includes("repo_aliases")) {
    const escaped = repo.replaceAll(".", String.raw`\.`);
    const keyRe = pythonRegex(String.raw`(?:^|[\s{,])["']?${escaped}["']?\s*:`, "im");
    if (keyRe.test(text)) deferNow("assets may alias this repo");
  }
}

function requirePlainPolicy(root: string): void {
  let policy;
  try {
    policy = selectedPolicy(root, true)[1];
  } catch {
    deferNow("repo policy check needs Python");
  }
  if (!policy.found) return;
  if (policy.errors.length > 0) deferNow("repo policy has errors");
  for (const key of ["Retro", "Retro lanes", "Retro land", "Priority", "Skill-version"])
    if (policy.fields.has(key) || policy.invalidFields.has(key))
      deferNow("repo policy sets retro or compatibility fields");
}

function requireCleanArchives(dir: string, blocked: ReadonlySet<string>): void {
  if (isAbsent(dir) || !lstatSync(dir).isDirectory()) return;
  for (const name of readdirSync(dir)) {
    if (!name.startsWith("ledger.jsonl.archive-")) continue;
    const text = readLedger(join(dir, name));
    if (text === undefined) continue;
    for (const row of parseRows(text)) {
      const event = get(row, "event");
      if (typeof event === "string" && blocked.has(event))
        deferNow("archive contains relevant retro event");
    }
  }
}

function formatStarted(stamp: string): string {
  const iso = NAIVE_TS.test(stamp) ? stamp + "+00:00" : stamp;
  const parsed = Date.parse(flagStamp(iso));
  if (Number.isNaN(parsed)) deferNow("retro start timestamp needs Python");
  if (iso.endsWith("Z")) return iso.slice(0, -1) + "+00:00";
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
  requirePlainPolicy(resolve(env.cwd));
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
  requireNoSteering(env);
  const repo = flagText(flags, "--repo") ?? "";
  if (!PLAIN_REPO.test(repo)) deferNow("repository name needs normalising");
  const assetsPath = resolveAssets(env);
  requirePlainAssets(assetsPath, repo);
  requirePlainPolicy(resolve(env.cwd));
  const dir = dirname(assetsPath);
  requireCleanArchives(dir, DISPATCH_EVENTS);
  const ledger = join(dir, "ledger.jsonl");
  const ref = cleanRef(dispatch);
  const claim = flagText(flags, "--claim");
  const signature = flagText(flags, "--signature");
  const before = readLedger(ledger);
  if (before === undefined) deferNow("ledger absent");
  if (hasMatchingReservation(parseRows(before), repo, ref, claim, signature))
    deferNow("matching reservation exists");
  try {
    mkdirSync(dir, { recursive: true });
    const lock = holdLockDb(realPathOf(ledger) + ".retro.lock.sqlite");
    try {
      const after = readLedger(ledger);
      if (after === undefined) return handled(1, [RELEASE_MISSING]);
      if (hasMatchingReservation(parseRows(after), repo, ref, claim, signature))
        deferNow("reservation appeared under lock");
      return handled(1, [RELEASE_MISSING]);
    } finally {
      lock.release();
    }
  } catch {
    return handled(1, [RESTORE]);
  }
}

export function runDeferredRetroCheck(argv: readonly string[], env: RetroEnv): RetroCommandResult {
  if (argv.includes("--dispatch") && argv.includes("--release"))
    return guarded(() => runReleaseMissing(argv, env));
  return guarded(() => runLiveReport(argv, env));
}
