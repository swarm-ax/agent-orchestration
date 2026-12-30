import { dirname } from "node:path";

import { parseJson, readAssets, readPolicy } from "../commands/selection/io.ts";
import { dispatchPolicyField } from "../commands/selection/policy-fields.ts";
import { isWholeDecimal, preference, type FieldCheck, type YamlMap } from "../core/entry.ts";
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
import { findPauseHold, requireNoPause } from "./pause-check.ts";
import {
  checkSkillVersion,
  isAscii,
  isRung,
  literalPath,
  parseNowFlag,
  providerIdKey,
  receiptMicros,
  refBlankOrUnprintable,
  serviceTiers,
} from "./receipt-parse.ts";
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
const HOUR_MICROS = 3_600_000_000n;

const badRef = "pass a single-line item label with --ref";
const badSelection = "pass the run ID printed by select with --selection";
const notUnique =
  "run orch.py ledger-check for missing or duplicate receipts, then rerun select with a fresh --run-id";
const badReceipt =
  "run orch.py ledger-check to inspect the invalid receipt; rerun select with a fresh --run-id";
const staleReceipt = "receipt expired or dated in the future; rerun select with a fresh --run-id";

function get(row: Fields, key: string): unknown {
  return Object.hasOwn(row, key) ? row[key] : undefined;
}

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

const oneOf = (value: unknown, choices: readonly string[]): boolean =>
  typeof value === "string" && choices.includes(value);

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

function requireQuietPolicy(root: string): void {
  const check: FieldCheck = (key, value) =>
    key === "Skill-version" ? [] : dispatchPolicyField(key, value, root).errors;
  const policy = readPolicy(root, check, false);
  checkSkillVersion(policy.fields.get("Skill-version"));
  if (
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
    if (typeof id !== "string") return deferNow("provider IDs");
    const key = providerIdKey(id);
    if (seen.has(key)) return deferNow("provider IDs");
    seen.add(key);
  }
}

function ttlHours(assets: YamlMap): number {
  const hours = preference(assets, "selection.receipt_ttl_hours");
  if (hours === undefined) return 24;
  const selection = preference(assets, "selection");
  if (
    typeof hours === "number" &&
    Number.isInteger(hours) &&
    hours > 0 &&
    hours < 2 ** 31 &&
    selection instanceof Map &&
    !isWholeDecimal(selection, "receipt_ttl_hours")
  )
    return hours;
  return deferNow("receipt TTL form");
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
  nowMicros: bigint,
): string | Pick<Accepted, "row" | "line" | "bound" | "selectCount"> {
  if (!isRunId(selection)) return badSelection;
  const entries = ledger.filter((entry) => get(entry.row, "run_id") === selection);
  const receipts = entries.filter((entry) => get(entry.row, "event") === "select-receipt");
  const [only] = receipts;
  if (receipts.length !== 1 || only === undefined) return notUnique;
  const receipt = only.text !== undefined ? parseJson(only.text) : only.row;
  if (!isObject(receipt)) return deferNow("receipt row needs Python");
  const stamp = receiptMicros(get(receipt, "ts"));
  if (stamp === undefined || !validReceipt(receipt)) return badReceipt;
  const selects = entries.filter((entry) => get(entry.row, "event") === "select");
  const boundRows = selects.filter((entry) => Object.hasOwn(entry.row, "worker_run"));
  if (boundRows.length === 0) {
    const hours = ttl();
    if (nowMicros < stamp || nowMicros - stamp >= BigInt(hours) * HOUR_MICROS) return staleReceipt;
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
): { assetsPath: string; home: string; ledger: string; now: number; nowMicros: bigint } {
  const userHome = env.env?.HOME;
  const assetsPath = literalPath(env.cwd, env.assetsPath, userHome);
  const home = dirname(assetsPath);
  const ledger = literalPath(env.cwd, input.ledger ?? `${home}/ledger.jsonl`, userHome);
  const nowMicros =
    input.now === undefined ? BigInt(Date.now()) * 1000n : parseNowFlag(input.now, env);
  if (
    !refBlankOrUnprintable(input.ref) &&
    input.selection !== undefined &&
    !isAscii(input.selection)
  )
    deferNow("non-ASCII run ID");
  return { assetsPath, home, ledger, now: Number(nowMicros / 1000n), nowMicros };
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

export function readReceiptWithHold(
  input: Selection,
  prepared: ReturnType<typeof prepareReceiptInput>,
  assets: YamlMap,
  journal: ReadJournal,
  env: DispatchEnv,
  insideLock = false,
  hooks?: DispatchHooks,
  exactPause = false,
): string | { hold: string } | Accepted {
  const { assetsPath, home, ledger, nowMicros } = prepared;
  const urlNumber = PULL_URL.exec(input.ref)?.[1] ?? BARE_REF.exec(input.ref)?.[1];
  const label = plainLabel(input.ref);
  if (exactPause) {
    const hold = findPauseHold(`${home}/plans`, input.ref, urlNumber, label, undefined, journal);
    if (hold !== undefined) return { hold };
  } else {
    checkDispatchPause(home, input.ref, journal, true);
  }
  hooks?.onLedgerRead?.(insideLock);
  const view = loadDispatchLedger(journal, ledger, env.env);
  if (refBlankOrUnprintable(input.ref)) return badRef;
  if (!isRunId(input.selection)) return badSelection;
  if (view.malformed === 2) deferNow("ledger line needs Python");
  const found = lookup(view.entries, input.selection, () => ttlHours(assets), nowMicros);
  return typeof found === "string"
    ? found
    : { ...found, assets, assetsPath, ledger, view, journal };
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
  const found = readReceiptWithHold(input, prepared, assets, journal, env, insideLock, hooks);
  if (typeof found !== "string" && "hold" in found) return deferNow("a plan may pause this ref");
  return found;
}
