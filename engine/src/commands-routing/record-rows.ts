import { pyStrip, shellQuote } from "../commands-dispatch/pycompat.ts";
// What a reviewer `select` records for a pick: the rows of `receipt_row` and `record_floor`, the
// rubric they carry and the bind suffix of the action.
import { orchCommand } from "../commands/landing/command.ts";
import { PyFloat, PyInt, type PyJson, type PyObject } from "../commands/landing/forge/py-json.ts";
import { ledgerRefKey } from "../commands/review/ledger-fields.ts";
import type { Row } from "../commands/review/projection.ts";
import { pythonRegex } from "../parity/regex.ts";
import { cleanRef } from "../projection/clean-ref.ts";
import type { ReviewRange } from "./argv.ts";
import { deferNow, type SelectContext } from "./types.ts";

/** What the record reads of the call. */
export type RecordedCall = {
  context?: SelectContext;
  range?: ReviewRange | undefined;
  paths?: string[];
  surfaceRule?: string;
  trackedImplementer?: true;
  orchestrator?: true;
  complexity: string;
  risk: string;
  ref: string;
  repo?: string;
  repoDir?: string;
  /** `auto` is not resolved yet. */
  runId?: string | undefined;
  rubric?: string | undefined;
};

/** What the record reads of the ranked pick. */
export type RecordedPick = {
  poolId: string;
  /** `provider:model@effort`. */
  rung: string;
  serviceTier: string;
  candidates: string[];
  /** `Map`s as Python writes them, so that a float stays a float. */
  scoreBreakdown: PyObject;
  provisional: boolean;
  /** `_dispatch_quota`'s exclusion counts; omitted when quota collection is absent. */
  quotaReasonMask?: PyObject | undefined;
  /** The action line before the bind suffix. */
  action: string;
  /** Set when Python would also record a follow-up in the assets. */
  followup?: { needs: string } | undefined;
  /** Set when the cap advisory about another repository's round is printed. */
  overrideMetadata?: { overrideReason: string; preOverridePick?: string } | undefined;
  shadowed?: boolean;
  /** Set when the cap advisory about another spelling of the pull request is printed. */
  aliased?: boolean;
  capMarks?: readonly string[] | undefined;
};

/** When and where the rows are written, and the identity of their ref. */
export type Stamp = {
  now: string;
  repo: string;
  identity: PyObject;
  shadowed: boolean;
  aliased?: boolean;
  scopeShadowed?: boolean;
  capMarks?: readonly string[] | undefined;
};

const SCORES = ["size", "uncertainty", "deps", "consequences", "verification", "coordination"];
const ITEM = pythonRegex(String.raw`^[A-Za-z0-9][A-Za-z0-9_.:-]*\Z`);
const QUOTA_REASON_KEYS: readonly string[] = ["exhausted", "capacity", "capped", "over_pace"];
const QUOTA_REASON_SET = new Set<string>(QUOTA_REASON_KEYS);

/** `decorate`: the identity of the ref, then the mark of the cap advisory. */
function decorated(
  row: Map<string, PyJson>,
  { identity, shadowed, aliased, scopeShadowed, capMarks }: Stamp,
): Row {
  row.set("ref_identity", identity);
  const marks: PyJson[] = [];
  for (const current of capMarks ?? [])
    marks.push(
      new Map<string, PyJson>([
        ["reader", "cap"],
        ["current", current],
        ["shadow", "unresolved"],
      ]),
    );
  if (aliased === true)
    marks.push(
      new Map<string, PyJson>([
        ["reader", "cap"],
        ["current", "distinct"],
        ["shadow", "same"],
      ]),
    );
  for (const reader of [shadowed ? "cap" : "", scopeShadowed === true ? "scope" : ""]) {
    if (!reader) continue;
    const mark = new Map<string, PyJson>([
      ["reader", reader],
      ["current", "distinct"],
      ["shadow", "unresolved"],
    ]);
    marks.push(mark);
  }
  if (marks.length) row.set("ref_shadow", marks);
  return row as unknown as Row;
}

/** `_parse_rubric`, with the six scores in `RUBRIC_KEYS` order. */
export function rubricOf(text: string): PyObject {
  const found = new Map<string, number>();
  for (const part of text.split(",")) {
    const cut = part.indexOf("=");
    const key = pyStrip(part.slice(0, Math.max(cut, 0)));
    const value = pyStrip(part.slice(cut + 1));
    if (cut < 0 || !SCORES.includes(key) || found.has(key) || !["0", "1", "2"].includes(value))
      return deferNow("the rubric is refused");
    found.set(key, Number(value));
  }
  if (found.size !== SCORES.length) return deferNow("the rubric is refused");
  const ordered = new Map<string, PyJson>();
  for (const key of SCORES) ordered.set(key, found.get(key) ?? 0);
  return ordered;
}

export function receiptRow(
  call: RecordedCall,
  pick: RecordedPick,
  stamp: Stamp,
  inputs: { run: string; rubric: PyObject | null },
): Row {
  return decorated(receiptFields(call, pick, stamp, inputs), stamp);
}

export function receiptFields(
  call: RecordedCall,
  pick: RecordedPick,
  stamp: Pick<Stamp, "now" | "repo">,
  inputs: { run: string; rubric: PyObject | null },
): Map<string, PyJson> {
  const { now, repo } = stamp;
  // Copied by hand: the native binary does not convert a list of strings into a row's list.
  const candidates: PyJson[] = [];
  for (const rung of pick.candidates) candidates.push(rung);
  const { ref, complexity, risk } = call;
  const row = new Map<string, PyJson>([
    ["event", "select-receipt"],
    ["ts", now],
    ["repo", repo],
    ["ref", ledgerRefKey(ref)],
    ["run_id", inputs.run],
    [
      "role",
      call.orchestrator ? "orchestrator" : call.trackedImplementer ? "implementer" : "reviewer",
    ],
    ["complexity", call.orchestrator ? null : complexity],
    ["risk", call.orchestrator ? null : risk],
    ["rubric", inputs.rubric],
    ["rung", pick.rung],
    ["service_tier", pick.serviceTier],
    ["candidates", candidates],
    ["provider_instance", pick.poolId],
    ["score_breakdown", pick.scoreBreakdown],
    ["provisional", pick.provisional],
  ]);
  if (ref.startsWith("#") && ITEM.test(ref.slice(1)) && cleanRef(ref) === ref)
    row.set("exact_shorthand", true);
  if (call.range?.final === true) {
    row.set("base", call.range.base);
    row.set("head", call.range.head);
    const families: PyJson[] = [];
    for (const family of call.range.families ?? []) families.push(family);
    row.set("review_families", families);
    if (call.range.usable) {
      const usable: PyJson[] = [];
      for (const family of call.range.usable) usable.push(family);
      row.set("usable_review_families", usable);
    }
    if (call.range.reservation) row.set("cycle", call.range.reservation.get("cycle") ?? null);
  }
  recordOverride(row, pick);
  recordTelemetry(row, call, pick);
  if (call.surfaceRule !== undefined) row.set("surface_rule", call.surfaceRule);
  return row;
}

function recordTelemetry(row: Map<string, PyJson>, call: RecordedCall, pick: RecordedPick): void {
  const shape = taskShape(call.orchestrator ? "" : call.risk, call.paths);
  if (shape.size > 0) row.set("task_shape", shape);
  if (pick.quotaReasonMask !== undefined)
    row.set("quota_reason_mask", normalizeQuotaReasonMask(pick.quotaReasonMask));
}

function recordOverride(row: Map<string, PyJson>, pick: RecordedPick): void {
  if (pick.overrideMetadata !== undefined) {
    row.set("override", true);
    row.set("override_reason", pick.overrideMetadata.overrideReason);
    if (pick.overrideMetadata.preOverridePick !== undefined)
      row.set("pre_override_pick", pick.overrideMetadata.preOverridePick);
  }
}

export function reservationRow(call: RecordedCall, stamp: Stamp, run?: string): Row | undefined {
  const slot = call.range?.reservation;
  if (!slot || run === undefined) return undefined;
  const row = new Map(slot);
  row.set("ts", stamp.now);
  row.set("selection", run);
  return decorated(row, stamp);
}

export function floorRow(call: RecordedCall, stamp: Stamp): Row {
  const row = new Map<string, PyJson>([
    ["event", "select-floor"],
    ["ts", stamp.now],
    ["repo", stamp.repo],
    ["ref", ledgerRefKey(call.ref)],
    ["role", "reviewer"],
    ["complexity", call.complexity],
    ["risk", call.risk],
  ]);
  if (call.range?.final === true) {
    row.set("base", call.range.base);
    row.set("head", call.range.head);
  }
  return decorated(row, stamp);
}

/** The action of a pick whose receipt `run` holds. */
export function boundAction(action: string, run: string, call?: RecordedCall): string {
  const separator = run.startsWith("-") ? "=" : " ";
  const command = `orch.py dispatch-check --selection${separator}${shellQuote(run)}`;
  const firm = action.replaceAll("; mark it provisional (log --provisional)", "");
  if (call?.range?.final === true) {
    const { base, head } = call.range;
    const bind = orchCommand(
      {
        ref: call.ref,
        current_harness: call.context?.actionHarness ?? "",
        repo_dir: call.repoDir === "" ? undefined : call.repoDir,
        assets: call.context?.actionAssets,
        base,
        head,
      },
      "dispatch-check",
      ["--final-review", "--ref", call.ref, "--selection=" + run],
      ["repo_dir", "assets", "base", "head"],
    );
    const prefix = "review-" + head + "-";
    const suffix = run.startsWith(prefix) ? run.slice(prefix.length) : run;
    const observed = pythonRegex(String.raw`^[0-9]+\Z`).test(suffix)
      ? shellQuote(run + ".json")
      : '"$DISPATCH_OBSERVATION"';
    return firm + "; bind its run with " + bind + " --observed " + observed;
  }
  return `${firm}; bind its run with ${command} ...`;
}

function normalizeQuotaReasonMask(mask: PyObject): PyObject {
  for (const key of mask.keys()) {
    if (!QUOTA_REASON_SET.has(key)) return deferNow("invalid quota_reason_mask needs Python");
  }
  const normalized = new Map<string, PyJson>();
  for (const key of QUOTA_REASON_KEYS) {
    const raw = mask.has(key) ? mask.get(key) : 0;
    if (typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0) {
      normalized.set(key, raw);
    } else if (raw instanceof PyInt) {
      const value = BigInt(raw.toString());
      if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER))
        return deferNow("invalid quota_reason_mask needs Python");
      normalized.set(key, Number(value));
    } else {
      return deferNow("invalid quota_reason_mask needs Python");
    }
  }
  return normalized;
}

/** Matches Python's `PurePosixPath(path.replace("\\", "/"))`. */
function normalizePosixPath(raw: string): string {
  const posix = raw.replaceAll("\\", "/");
  let leading = 0;
  while (posix.charAt(leading) === "/") leading++;
  const prefix = leading === 2 ? "//" : leading >= 1 ? "/" : "";
  const joined = posix
    .split("/")
    .filter((p) => p !== "" && p !== ".")
    .join("/");
  if (prefix !== "") return prefix + joined;
  return joined === "" ? "." : joined;
}

/** Task features for receipts without persisting raw path strings. */
function taskShape(risk: string, paths?: string[]): PyObject {
  const shape = new Map<string, PyJson>();
  if (risk !== "") shape.set("touches_high_risk", risk === "high");
  if (paths === undefined || paths.length === 0) return shape;
  const files = new Set(paths.map(normalizePosixPath));
  const suffixes = new Set<string>();
  let tests = 0;
  for (const file of files) {
    const parts = file.toLowerCase().split("/");
    const name = parts.pop() ?? "";
    const dot = name.lastIndexOf(".");
    const stem = dot > 0 ? name.slice(0, dot) : name;
    if (dot > 0) suffixes.add(name.slice(dot));
    if (
      parts.some((part) => ["test", "tests", "__tests__"].includes(part)) ||
      stem.startsWith("test_") ||
      ["_test", ".test", ".spec"].some((end) => stem.endsWith(end))
    )
      tests++;
  }
  shape.set("files_log2", new PyFloat(Math.round(Math.log2(files.size) * 100) / 100));
  shape.set("test_ratio", new PyFloat(tests / files.size));
  shape.set(
    "lang_ts",
    [".ts", ".tsx", ".mts", ".cts"].some((ext) => suffixes.has(ext)),
  );
  shape.set("lang_py", suffixes.has(".py") || suffixes.has(".pyi"));
  return shape;
}
