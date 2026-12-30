import { dirname } from "node:path";

import { get, readLedger } from "../commands/retro/ledger.ts";
import { parseJson, readAssets, readPolicy } from "../commands/selection/io.ts";
import { dispatchPolicyField } from "../commands/selection/policy-fields.ts";
import { preference, type FieldCheck, type YamlMap } from "../core/entry.ts";
import { pythonRegex } from "../parity/regex.ts";
import {
  createReadJournal,
  loadDispatchLedger,
  watchDispatchInputs,
  withArchiveMemo,
  type DispatchLedgerView,
  type LedgerEntry,
  type ReadJournal,
} from "./dispatch-ledger.ts";
import { requireNoPause } from "./pause-check.ts";
import { isAscii, isPrintable, isProviderModelEffort, pyStrip, serviceTiers } from "./pycompat.ts";
import { deferNow, type DispatchEnv, type DispatchHooks, transfersSet } from "./result.ts";

export { withArchiveMemo };
export { rereadOnce } from "../commands/review/entry-e1.ts";

const roles = ["implementer", "reviewer", "orchestrator"];
const complexities = ["trivial", "standard", "hard", "frontier"];
const risks = ["low", "medium", "high"];
const rubricKeys = ["size", "uncertainty", "deps", "consequences", "verification", "coordination"];

const PULL_URL = pythonRegex(
  String.raw`^https://github\.com/[a-z0-9-]+/[a-z0-9_.-]+/pull/([1-9][0-9]{0,8})\Z`,
);
const BARE_REF = pythonRegex(String.raw`^#([1-9][0-9]{0,8})\Z`);
const SIMPLE_LABEL = pythonRegex(String.raw`^[A-Za-z][A-Za-z0-9_-]*\Z`);
const GENERATED_ID = pythonRegex(String.raw`^i-[0-9a-f]{8}(?:-[0-9]+)?\Z`, "i");
const PLAIN_RUN = pythonRegex(String.raw`^[A-Za-z0-9._:/-]+\Z`);
const ESCAPE = pythonRegex(String.raw`%([0-9a-fA-F]{2})`);
const STAMP = pythonRegex(
  String.raw`^([1-9][0-9]{3})-([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2}):([0-9]{2})(Z|[+-]([0-9]{2}):([0-9]{2}))?\Z`,
);
const DOT_DOT = pythonRegex(String.raw`(?:^|/)\.\.(?:/|\Z)`);
const TTL_LINE = pythonRegex(
  String.raw`^[ \t]*(?:receipt_ttl_hours:[ \t]*[1-9][0-9]{0,8}|selection:[ \t]*\{[ \t]*receipt_ttl_hours:[ \t]*[1-9][0-9]{0,8}[ \t]*\})[ \t]*(?:#[^\r\n]*)?$`,
  "m",
);

const badRef = "pass a single-line item label with --ref";
const badSelection = "pass the run ID printed by select with --selection";
const notUnique =
  "run orch.py ledger-check for missing or duplicate receipts, then rerun select with a fresh --run-id";
const badReceipt =
  "run orch.py ledger-check to inspect the invalid receipt; rerun select with a fresh --run-id";
const staleReceipt = "receipt expired or dated in the future; rerun select with a fresh --run-id";

function decodeOnce(text: string): string {
  let out = "";
  let rest = text;
  for (let match = ESCAPE.exec(rest); match !== null; match = ESCAPE.exec(rest)) {
    out += rest.slice(0, match.index) + String.fromCharCode(parseInt(match[1] ?? "", 16));
    rest = rest.slice(match.index + match[0].length);
  }
  return out + rest;
}

export function isRunId(value: string): boolean {
  if (!isAscii(value)) deferNow("non-ASCII run ID");
  if (value.length === 0 || value.length > 200) return false;
  return PLAIN_RUN.test(decodedRun(value));
}

export function decodedRun(value: string): string {
  let decoded = value;
  for (let round = 0; round < 4 && decoded.includes("%"); round++) decoded = decodeOnce(decoded);
  return decoded;
}

function stampTime(value: unknown, needsZone: boolean): number {
  const match = typeof value === "string" ? STAMP.exec(value) : null;
  if (match === null || (needsZone && match[7] === undefined)) return deferNow("timestamp form");
  const part = (at: number): number => Number(match[at] ?? "0");
  const zone = match[7] ?? "Z";
  const offset = zone === "Z" ? 0 : (part(8) * 60 + part(9)) * (zone.startsWith("-") ? -1 : 1);
  const wall = Date.UTC(part(1), part(2) - 1, part(3), part(4), part(5), part(6));
  const canonical = new Date(wall).toISOString().slice(0, 19);
  if (canonical !== match[0].slice(0, 19) || part(8) > 23 || part(9) > 59)
    deferNow("timestamp out of range");
  return wall - offset * 60_000;
}

const oneOf = (value: unknown, choices: readonly string[]): boolean =>
  typeof value === "string" && choices.includes(value);

function isRung(value: unknown): boolean {
  if (typeof value !== "string") return false;
  if (!isAscii(value)) deferNow("non-ASCII rung");
  return isProviderModelEffort(value);
}

type Fields = Readonly<Record<string, unknown>>;

const isObject = (value: unknown): value is Fields =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isNumber = (value: unknown): boolean =>
  typeof value === "number" || (isObject(value) && Object.hasOwn(value, "\0float"));

function validScore(value: unknown, escalation: boolean): boolean {
  if (!isObject(value) || !Object.hasOwn(value, "capability")) return false;
  const capability = get(value, "capability");
  if (!isNumber(capability) && !(escalation && capability === null)) return false;
  const cost = get(value, "measured_cost");
  return cost === undefined || (Array.isArray(cost) && cost.every(isNumber));
}

function validRubric(rubric: unknown): boolean {
  if (rubric === null) return true;
  if (!isObject(rubric) || Object.keys(rubric).length !== rubricKeys.length) return false;
  return rubricKeys.every((key) => {
    const score = get(rubric, key);
    return typeof score === "number" && score >= 0 && score <= 2;
  });
}

function validContext(row: Fields, key: string, choices: readonly string[]): boolean {
  if (!Object.hasOwn(row, key)) return false;
  const value = row[key];
  return oneOf(value, choices) || (value === null && row.role === "orchestrator");
}

function validReceipt(row: Fields): boolean {
  const ref = get(row, "ref");
  const candidates = get(row, "candidates");
  const scores = get(row, "score_breakdown");
  if (typeof get(row, "repo") !== "string" || !(ref === null || typeof ref === "string"))
    return false;
  if (!oneOf(get(row, "role"), roles) || !validContext(row, "complexity", complexities))
    return false;
  if (!validContext(row, "risk", risks) || typeof get(row, "provisional") !== "boolean")
    return false;
  if (!oneOf(get(row, "service_tier"), serviceTiers)) return false;
  if (!Object.hasOwn(row, "rubric") || !validRubric(get(row, "rubric"))) return false;
  const rung = get(row, "rung");
  if (!isRung(rung) || !Array.isArray(candidates) || !candidates.every(isRung)) return false;
  if (candidates.length === 0 || candidates[0] !== rung) return false;
  const unique = new Set(candidates);
  if (unique.size !== candidates.length || !isObject(scores)) return false;
  const names = Object.keys(scores);
  if (names.length !== unique.size || !names.every((name) => unique.has(name))) return false;
  const escalation = get(row, "escalation") === true;
  return Object.values(scores).every((value) => validScore(value, escalation));
}

function literal(cwd: string, path: string): string {
  if (path === "" || path.startsWith("~") || path.endsWith("/") || DOT_DOT.test(path))
    deferNow("path form");
  return path.startsWith("/") ? path : `${cwd}/${path}`;
}

function requireQuietPolicy(root: string): void {
  const check: FieldCheck = (key, value) => dispatchPolicyField(key, value, root).errors;
  const policy = readPolicy(root, check, false);
  if (
    policy.warnings.length > 0 ||
    policy.fields.has("Skill-version") ||
    policy.invalidFields.has("Skill-version") ||
    policy.errors.some((error) => error.startsWith("cannot read "))
  )
    deferNow("repository policy needs Python");
}

function requirePlainAssets(assets: YamlMap): void {
  if (assets.has("harnesses")) deferNow("harness overlays");
  if ((preference(assets, "ledger.layout") ?? "single") !== "single") deferNow("ledger layout");
  const providers = assets.get("providers") ?? [];
  if (!Array.isArray(providers)) return deferNow("providers shape");
  const seen = new Set<string>();
  for (const pool of providers) {
    const id = pool instanceof Map ? pool.get("id") : undefined;
    if (typeof id !== "string" || !isAscii(id) || seen.has(id.toLowerCase()))
      return deferNow("provider IDs");
    seen.add(id.toLowerCase());
  }
}

function ttlHours(assets: YamlMap, path: string): number {
  const hours = preference(assets, "selection.receipt_ttl_hours");
  if (hours === undefined) return 24;
  // `path` is the assets file, and dispatch and item calls hand its failures to Python.
  const text = readLedger(path, (_kind, reason) => deferNow(reason)) ?? "";
  if (
    typeof hours !== "number" ||
    text.split("receipt_ttl_hours").length !== 2 ||
    !TTL_LINE.test(text)
  )
    return deferNow("receipt TTL form");
  return hours;
}

/** A bound `select` row matching the receipt's `run_id`. */
export type BoundSelect = { row: Fields; line: string | undefined };

/** A receipt Python accepts, with its ledger line (when active) and pre-lock journal view. */
export type Accepted = {
  row: Fields;
  line: string | undefined;
  assets: YamlMap;
  assetsPath: string;
  ledger: string;
  view: DispatchLedgerView;
  journal: ReadJournal;
  /** The existing `select` row carrying `worker_run`, when unique. */
  bound?: BoundSelect;
  /** Total `select` rows sharing `run_id` with this receipt. */
  selectCount: number;
};

function lookup(
  ledger: readonly LedgerEntry[],
  selection: string,
  ttl: () => number,
  now: number,
): string | Pick<Accepted, "row" | "line" | "bound" | "selectCount"> {
  if (!isRunId(selection)) return badSelection;
  const entries = ledger.filter((entry) => get(entry.row, "run_id") === selection);
  const receipts = entries.filter((entry) => get(entry.row, "event") === "select-receipt");
  const [only] = receipts;
  if (receipts.length !== 1 || only === undefined) return notUnique;
  const receipt = only.text !== undefined ? parseJson(only.text) : only.row;
  if (!isObject(receipt)) return deferNow("receipt row needs Python");
  const stamp = stampTime(get(receipt, "ts"), false);
  if (!validReceipt(receipt)) return badReceipt;
  const selects = entries.filter((entry) => get(entry.row, "event") === "select");
  const boundRows = selects.filter((entry) => Object.hasOwn(entry.row, "worker_run"));
  if (boundRows.length === 0) {
    const hours = ttl();
    if (now < stamp || now - stamp >= hours * 3_600_000) return staleReceipt;
  }
  const boundEntry = boundRows.length === 1 ? boundRows[0] : undefined;
  const bound =
    boundEntry === undefined ? undefined : { row: boundEntry.row, line: boundEntry.text };
  return {
    row: receipt,
    line: only.text,
    selectCount: selects.length,
    ...(bound === undefined ? {} : { bound }),
  };
}

export type Selection = {
  ref: string;
  selection: string;
  ledger: string | undefined;
  now: string | undefined;
};

export function prepareReceiptInput(
  input: Omit<Selection, "selection"> & { selection?: string },
  env: DispatchEnv,
): { assetsPath: string; home: string; ledger: string; now: number } {
  const assetsPath = literal(env.cwd, env.assetsPath);
  const home = dirname(assetsPath);
  const ledger = literal(env.cwd, input.ledger ?? `${home}/ledger.jsonl`);
  if (!isAscii(input.ref)) deferNow("non-ASCII ref");
  const now = input.now === undefined ? Date.now() : stampTime(input.now, true);
  if (
    !(pyStrip(input.ref) === "" || !isPrintable(input.ref)) &&
    input.selection !== undefined &&
    !isAscii(input.selection)
  )
    deferNow("non-ASCII run ID");
  return { assetsPath, home, ledger, now };
}

export function openDispatchJournal(
  prepared: ReturnType<typeof prepareReceiptInput>,
  env: DispatchEnv,
  observed?: string,
): ReadJournal {
  const journal = createReadJournal();
  watchDispatchInputs(journal, {
    assetsPath: prepared.assetsPath,
    cwd: env.cwd,
    repoRoot: env.repoRoot,
    plansDir: `${prepared.home}/plans`,
    ...(observed === undefined ? {} : { observed }),
  });
  return journal;
}

export function receiptAssets(env: DispatchEnv, assetsPath: string): YamlMap {
  requireQuietPolicy(env.repoRoot);
  const assets = readAssets(assetsPath);
  requirePlainAssets(assets);
  if (transfersSet(preference(assets, "review.repo_transfers"))) deferNow("repository transfers");
  if ((preference(assets, "dispatch.verify") ?? "check") !== "check")
    deferNow("dispatch verification is not check");
  return assets;
}

export function plainLabel(ref: string): string | undefined {
  return SIMPLE_LABEL.test(ref) && !GENERATED_ID.test(ref) ? ref : undefined;
}

export function checkDispatchPause(
  home: string,
  ref: string,
  journal: ReadJournal,
  refOnly = false,
): void {
  const urlNumber = PULL_URL.exec(ref)?.[1] ?? BARE_REF.exec(ref)?.[1];
  requireNoPause(`${home}/plans`, ref, urlNumber, plainLabel(ref), undefined, journal, refOnly);
}

export function readReceipt(
  input: Selection,
  prepared: ReturnType<typeof prepareReceiptInput>,
  assets: YamlMap,
  journal: ReadJournal,
  env: DispatchEnv,
  insideLock = false,
  hooks?: DispatchHooks,
): string | Accepted {
  const { assetsPath, home, ledger, now } = prepared;
  checkDispatchPause(home, input.ref, journal, true);
  hooks?.onLedgerRead?.(insideLock);
  const view = loadDispatchLedger(journal, ledger, env.env);
  if (pyStrip(input.ref) === "" || !isPrintable(input.ref)) return badRef;
  if (!isRunId(input.selection)) return badSelection;
  if (view.malformed === 2) deferNow("ledger line needs Python");
  const found = lookup(view.entries, input.selection, () => ttlHours(assets, assetsPath), now);
  return typeof found === "string"
    ? found
    : { ...found, assets, assetsPath, ledger, view, journal };
}
