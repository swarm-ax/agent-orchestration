// Typed policy field grammars of orch_policy_parser.py and orch_policy_schema.py. A value is
// handled only when it is certain to match Python; its diagnostics mostly stay Python's.
import { realpathSync, statSync } from "node:fs";
import { join, relative } from "node:path";

import { pyRepr } from "../../core/entry.ts";
import { pyPrintable } from "../../host/text.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { globRegExp } from "../review/glob.ts";
import { shellWords } from "../shared/shell-words.ts";
import { parseJson } from "./io.ts";
import { models } from "./models-field.ts";
import { deferNow } from "./types.ts";

export type Field = {
  errors: string[];
  invalidOption?: string;
  /** `[compact items, --full lines]` for the fields Python renders as lists. */
  list?: [string[], string[]];
};

const re = (source: string) => pythonRegex(source);
const edges = re(String.raw`^\s+|(?<!\s)\s+$`);
const strip = (text: string) => text.split(edges).join("");
const space = re(String.raw`\s`);
const link = re(String.raw`!?\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)`);
// The next token of a `;`-separated list: a quoted span, a nesting mark or plain text.
const span = re(String.raw`^(?:${"`"}[^${"`"}]*${"`"}?|[\[\]();]|[^${"`"}\[\]();]+)`);
const regexSpan = re(String.raw`^\s*\/(?:\\.|[^\\/])*(?:\/|\\?$)`);

/** `;`-separated items outside `(...)`, `[...]`, backticks and, for regexes, `/.../`. */
export function splitItems(text: string, regexMode = false): string[] {
  const items: string[] = [];
  let item = "";
  let paren = 0;
  let bracket = 0;
  for (let rest = text; rest !== "";) {
    const opening = regexMode && strip(item) === "" ? regexSpan.exec(rest) : null;
    const token = (opening ?? span.exec(rest))?.[0] ?? "";
    rest = rest.slice(token.length);
    if (token === ";" && paren === 0 && bracket === 0) {
      items.push(item);
      item = "";
      continue;
    }
    paren = Math.max(0, paren + (token === "(" ? 1 : token === ")" ? -1 : 0));
    bracket = Math.max(0, bracket + (token === "[" ? 1 : token === "]" ? -1 : 0));
    item += token;
  }
  return [...items, item].map(strip).filter((entry) => entry !== "");
}

// Brackets defer too: with Retro lanes, Python also compiles the class and can reject it.
const unsafeGlob = re(String.raw`[\s,{}:\[\]]|\*\*\*|//|^[/~!]|(^|/)\.\.?(/|$)`);

/** A glob that parses with no diagnostic in any of Python's glob checks. */
const cleanGlob = (glob: string): boolean => !unsafeGlob.test(glob) && !link.test(glob);

const prefixed = pythonRegex(String.raw`^(source|class):(.*)$`, "s");
const outsidePath = re(String.raw`[\\*?]|^[/~]|(^|/)\.\.(/|$)`);
const autoActivating = pythonRegex(String.raw`auto[-_ ]*activat`, "i");
const trailingSlashes = re(String.raw`/+\Z`);
const outerTicks = re("^`([^`]+)`\\Z");

function retroLandCommand(raw: string): boolean {
  const inner = outerTicks.exec(raw)?.[1];
  const command = inner === undefined ? raw : strip(inner);
  if (command === "" || command.includes("`") || !pyPrintable(command)) return false;
  const argv = shellWords(command);
  return Array.isArray(argv) && (argv[0] ?? "") !== "";
}

function sourceFile(path: string, dir: string): boolean {
  const target = join(dir, path);
  if (path === "" || outsidePath.test(path)) return false;
  if (space.test(path) || link.test(path)) return false;
  return (
    statSync(target, { throwIfNoEntry: false })?.isFile() === true &&
    !relative(realpathSync(dir), realpathSync(target)).startsWith("..")
  );
}

/** One `High risk` item as `[kind, value]`; anything with a diagnostic defers. */
function riskItem(item: string, dir: string, allowAutoActivating = false): [string, string] {
  const [, kind = "glob", rest = item] = prefixed.exec(item) ?? [];
  const value = strip(rest);
  const valid =
    kind === "source"
      ? sourceFile(value, dir)
      : kind === "class"
        ? (allowAutoActivating && value === "auto-activating") ||
          (value !== "" && !autoActivating.test(value))
        : cleanGlob(value);
  return valid ? [kind, value] : deferNow("High risk diagnostics");
}

// A class with ASCII letters, digits and ranges compiles alike in both engines.
const simpleClass = pythonRegex(String.raw`\[[!^]?(?:[a-zA-Z0-9](?:-[a-zA-Z0-9])?)+\]`, "g");
const invalidTargetGlob = re(String.raw`[\s,{}:\[\]]|\*\*\*|^[/~]|(^|/)\.\.(/|$)`);

export function targetGlob(glob: string): boolean {
  if (link.test(glob) || invalidTargetGlob.test(glob.replaceAll(simpleClass, "x"))) return false;
  try {
    globRegExp(glob.startsWith("./") ? glob.slice(2) : glob);
    return true;
  } catch {
    return false;
  }
}

/** Rules from a committed target. Policy lint warnings are advisory for select. */
export function highRiskItems(value: string, dir: string): [string, string][] {
  return splitItems(value).map((item) => {
    if (item.startsWith("source:")) return riskItem(item, dir);
    const [, kind = "glob", rest = item] = prefixed.exec(item) ?? [];
    const text = strip(rest);
    if (kind === "class" ? text !== "" : targetGlob(item)) return [kind, text];
    // Parser errors invalidate the entire target; Python owns its fallback and warning order.
    return deferNow("High risk diagnostics");
  });
}

function highRisk(value: string, dir: string): Field {
  const items = splitItems(value).map((item) => riskItem(item, dir));
  return {
    errors: [],
    list: [
      items.map(([kind, text]) => (kind === "glob" ? text : `${kind}:${text}`)),
      items.map(([kind, text]) => `${kind}: ${text}`),
    ],
  };
}

const failure = re(String.raw`^\/((?:\\.|[^\\/])+)\/\s*=>\s*(rerun|${"`"}[^${"`"}]*${"`"})$`);
// Regexes both engines compile alike: literals, punctuation and class escapes, `.` and anchors.
const safeRegex = re(
  String.raw`^(?:\^|\$|\||\\[bB]|(?:[^\\()\[\]{}*+?^$|]|\\[\\/.()\[\]{}*+?^$|\-dswDSW])[*+?]?)*$`,
);

function knownFailures(value: string): Field {
  const shown = splitItems(value, true).map((item) => {
    const [, body = "", action = ""] = failure.exec(item) ?? [];
    const command = action === "rerun" ? action : `\`${strip(action.slice(1, -1))}\``;
    if (command === "``" || body === "" || !safeRegex.test(body.replaceAll("\\/", "/")))
      deferNow("Known failures diagnostics or Python re");
    return `/${body}/ => ${command}`;
  });
  return { errors: [], list: [shown, shown] };
}

type Check = (value: unknown) => boolean;
type Drop = (field: string, values: Record<string, unknown>) => Record<string, unknown>;
const flag: Check = (value) => typeof value === "boolean";
const whole: Check = (value) => Number.isInteger(value) && Number(value) >= 0;
const count: Check = (value) =>
  Number.isInteger(value) && Number(value) > 0 && Number(value) <= 2 ** 31 - 1;
const nonnegative: Check = (value) => whole(value) && Number(value) <= 2 ** 31 - 1;
const percent: Check = (value) => value === null || (count(value) && Number(value) <= 100);
const oneOf =
  (...choices: string[]): Check =>
  (value) =>
    typeof value === "string" && choices.includes(value);
const CAP_EXEMPT = oneOf("off", "critical", "high");
const ratio: Check = (value) => {
  const number = value instanceof Object && "\0float" in value ? value["\0float"] : value;
  return typeof number === "number" && number >= 0 && number <= 1;
};
const word = re(String.raw`^[\w.-]+\Z`);
const matches =
  (pattern: RegExp): Check =>
  (value) =>
    typeof value === "string" && pattern.test(value);
const isRecord: Check = (value) =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const mapValues = (value: unknown, check: (key: string, item: unknown) => boolean): boolean =>
  isRecord(value) &&
  Object.entries(value as Record<string, unknown>).every(([key, item]) => check(key, item));
const childHealth: Check = (value) =>
  value === "off" ||
  mapValues(
    value,
    (key, item) =>
      ["window_hours", "cap_closures", "repeat_friction", "escalations"].includes(key) &&
      count(item) &&
      (key !== "repeat_friction" || Number(item) >= 2),
  );
const target = re(String.raw`^[^\x00-\x1f]+\Z`);
const textPath: Check = (value) =>
  typeof value === "string" &&
  value
    .replace(trailingSlashes, "")
    .split("/")
    .every((part) => word.test(part) && part !== "." && part !== "..");

export const SURFACE: Record<string, Check> = {
  delegate_high_risk: flag,
  orchestrator_min_phases: count,
  orchestrator_min_children: count,
  orchestrator_min_hours: count,
  orchestrator_on_stacked: flag,
  orchestrator_on_other_repo: flag,
  orchestrator_on_owner_steers: flag,
};

/** `_PROCESS_MAPS`, without the nested options; an option missing here defers. */
const MAPS = new Map<string, Record<string, Check>>([
  [
    "Context",
    {
      refresh_tokens: (value: unknown) => value === null || count(value),
      refresh_percent: percent,
    },
  ],
  ["Surface", SURFACE],
  ["Usage", { flag_unapproved_fast: flag }],
  [
    "Worktrees",
    {
      retire: oneOf("advise", "auto", "off"),
      min_idle_hours: nonnegative,
      advise_over: nonnegative,
    },
  ],
  ["Release", { notify: oneOf("active-only", "all", "none") }],
  [
    "Supervision",
    { report_progress: oneOf("on-state-change", "always"), child_health: childHealth },
  ],
  [
    "Tick",
    {
      interval_minutes: count,
      jitter_seconds: nonnegative,
      stall_minutes: count,
      stall_minutes_by_work_type: (value) =>
        mapValues(
          value,
          (key, item) => re(String.raw`^[a-z][a-z0-9_-]*\Z`).test(key) && count(item),
        ),
      max_quiet_ticks: count,
      pr_hold_hours: count,
      signal_timeout_seconds: count,
      signals: (value) => Array.isArray(value) && value.every(matches(word)),
    },
  ],
  [
    "Ledger",
    {
      daily_min_ratio: ratio,
      daily_min_baseline_rows: count,
      friction_default_category: oneOf(
        "navigation",
        "automated-checks",
        "coding-standards",
        "agents-md",
        "tool-economy",
        "no-ops",
        "information-access",
        "refusal",
        "unknown",
      ),
      friction_default_severity: oneOf("P0", "P1", "P2", "P3"),
      usage_enabled: flag,
      usage_source_bytes: count,
      usage_max_rows: count,
    },
  ],
  [
    "Board",
    {
      language: matches(re(String.raw`^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*\Z`)),
      stale_hours: count,
      owner_question_reminder_hours: count,
      reconcile: flag,
      forge_cache_ttl_seconds: nonnegative,
      forge_batch_size: count,
      forge_timeout_seconds: count,
      issue_growth_days: count,
      close_after_days: nonnegative,
      thread_id_max_chars: count,
    },
  ],
  [
    "Review-options",
    {
      max_rounds: count,
      round_counting: oneOf("patch", "review"),
      on_cap: oneOf("final-review", "close-and-redesign", "ask"),
      block_followups_before_cap: flag,
      chain_automatic_merges: flag,
      max_self_passes: whole,
      allow_authorized_exception: flag,
      text_only_paths: (value) => Array.isArray(value) && value.every(textPath),
      post_cap_fix_review: oneOf("never", "once"),
      followup_target: (value) => matches(target)(value) && strip(String(value)) !== "",
      changelog_fragment_dir: textPath,
      stop_on_regression: flag,
      reviewer_runs_ci_suites: flag,
    },
  ],
  ["Refusal", { retries: whole, reword_first: flag, max_families: count }],
  ["Priority", { enabled: flag, default_reach: oneOf("repo", "skill") }],
  [
    "Retro",
    {
      gate_manual_clear_ratio: ratio,
      gate_min_resolved: count,
      max_groups_per_day: count,
      cap_exempt_severity: CAP_EXEMPT,
    },
  ],
]);
const reviewSignal: Check = (value) => {
  if (typeof value !== "string") return false;
  if (value.startsWith("status:review/cross-family/") || value.includes("<PR>"))
    return value === "status:review/cross-family/<PR>";
  const colon = value.indexOf(":");
  const name = value.slice(colon + 1);
  return (
    value === "none" ||
    (colon >= 0 &&
      ["status", "label"].includes(value.slice(0, colon)) &&
      name !== "" &&
      pyPrintable(name) &&
      strip(name) === name)
  );
};
const negatedGlob = (glob: string): boolean => {
  for (let i = 0; i < glob.length; i += 1) {
    if (glob[i] !== "[") continue;
    const end = glob.indexOf("]", i + 1);
    if (end <= i + 1) continue;
    const next = glob[i + 1];
    if (next === "!" || next === "^") return true;
    if (!glob.slice(i + 1, end).includes("/")) i = end;
  }
  return false;
};
const productionPatterns: Check = (value) => {
  if (typeof value !== "string") return false;
  const items = splitItems(value);
  if (items.some(negatedGlob)) deferNow("negated glob class in Prod");
  return items.length > 0 && items.every((item) => !space.test(item));
};
const CHOICES = new Map<string, Check>([
  ["Prod", productionPatterns],
  ["Review-signal", reviewSignal],
  [
    "Prod-remote",
    (value) =>
      matches(re(String.raw`^[A-Za-z0-9_][A-Za-z0-9_.-]*\Z`))(value) &&
      !String(value).includes("..") &&
      !String(value).endsWith("."),
  ],
  ["Merge-queue", oneOf("on", "off")],
  ["Merge-queue-checks", oneOf("auto", "before-enqueue", "in-queue")],
  ["Rebalance", oneOf("auto", "suggest", "off")],
  ["Worker-self-review", oneOf("none", "cheap", "full")],
  ["Publish-mode", oneOf("draft+hold", "ready+hold", "queue-on-publish")],
  ["Review-attest", oneOf("reviewer", "orchestrator-with-run-id")],
  ["Prod-changes", oneOf("delegate", "direct-on-incident", "ask")],
  ["Prod-window-override", oneOf("ask", "allow")],
  ["Report-acks", oneOf("true", "false")],
  ["Owner-language", matches(re(String.raw`^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*\Z`))],
  ["Repo-name", (value) => matches(word)(value) && value !== "." && value !== ".."],
]);
/** Free text; `--check` verifies the links of these. */
export const PLAIN =
  "Implement|Review|PR|Land|Evidence|Verification|Checkpoints|Conversations".split("|");
const jsonKey = re(String.raw`("(?:[^"\\]|\\.)*")(?=\s*:)`);

/** Python refuses duplicate keys in the retro fields. */
function uniqueKeys(raw: string): void {
  const keys = raw.split(jsonKey).filter((_, at) => at % 2 === 1);
  if (new Set(keys.map((key) => String(parseJson(key)))).size !== keys.length)
    deferNow("duplicate JSON key");
}

function lanes(raw: string, dir: string): Field {
  uniqueKeys(raw);
  const rules = parseJson(raw);
  if (!(rules instanceof Object) || Array.isArray(rules)) return deferNow("retro lanes");
  const record = rules as Record<string, unknown>;
  for (const glob of Object.keys(record)) {
    const lane = record[glob];
    if (!oneOf("direct", "reviewed-pr", "owner-decision")(lane)) deferNow("retro lane");
    // Python checks the key as written: `pyRepr` changes a backslash or unprintable character.
    const rewritten =
      glob === "" || space.test(glob) || glob.includes(";") || pyRepr(glob) !== `'${glob}'`;
    if (glob !== "default" && (rewritten || riskItem(glob, dir)[0] !== "glob"))
      deferNow("retro lane glob");
  }
  return { errors: [] };
}

function mapField(key: string, raw: string, spec: Record<string, Check>, drop?: Drop): Field {
  if (key === "Retro") uniqueKeys(raw);
  const values = parseJson(raw);
  const object = typeof values === "object" && values !== null && !Array.isArray(values);
  const parsed = (object ? values : {}) as Record<string, unknown>;
  const record = drop === undefined ? parsed : drop(key, parsed);
  const names = Object.keys(record);
  if (
    key === "Supervision" &&
    isRecord(record.child_health) &&
    Object.keys(record.child_health as Record<string, unknown>).some(
      (name) => !["window_hours", "cap_closures", "repeat_friction", "escalations"].includes(name),
    )
  )
    deferNow("unknown policy option");
  if (names.some((name) => !Object.hasOwn(spec, name))) deferNow("unknown policy option");
  const capFix = record.post_cap_fix_review;
  if (drop !== undefined && key === "Review-options" && capFix !== undefined)
    if (spec.post_cap_fix_review?.(capFix) !== true)
      return { errors: ['set Review-options.post_cap_fix_review to "never" or "once"'] };
  const valid = object && names.every((name) => spec[name]?.(record[name]) === true);
  return valid ? { errors: [] } : invalidMap(key, record, drop !== undefined);
}

function invalidMap(key: string, record: Record<string, unknown>, typed: boolean): Field {
  if (key === "Review-options" || (key === "Retro" && !typed)) deferNow("strict policy options");
  const option = record.cap_exempt_severity;
  if (key === "Retro" && option !== undefined && !CAP_EXEMPT(option))
    return {
      errors: ["Retro.cap_exempt_severity: expected off, critical, or high"],
      invalidOption: "Retro.cap_exempt_severity",
    };
  return { errors: [`${key}: invalid value (see references/repo-policy.md)`] };
}

/** One field's grammar. */
export function parseField(key: string, value: string, dir: string, drop?: Drop): Field {
  if (PLAIN.includes(key)) return { errors: [] };
  if (key === "Models") return models(splitItems(value));
  if (key === "High risk") return highRisk(value, dir);
  if (key === "Known failures") return knownFailures(value);
  if (key === "Retro lanes") return lanes(value, dir);
  if (key === "Retro land") {
    if (link.test(value) || !retroLandCommand(value)) deferNow("retro land command");
    return { errors: [] };
  }
  if (key === "Merged-result check" || key === "Merged-result env") {
    const parsed = parseJson(value);
    const valid =
      Array.isArray(parsed) &&
      (key === "Merged-result env" || parsed.length > 0) &&
      parsed.every(
        (item: unknown) =>
          typeof item === "string" &&
          (key === "Merged-result env"
            ? re(String.raw`^[A-Za-z_][A-Za-z0-9_]*\Z`).test(item)
            : item !== "" && !item.includes("\0")),
      );
    return { errors: valid ? [] : [`${key}: invalid value (see references/repo-policy.md)`] };
  }
  const spec = MAPS.get(key);
  if (spec) return mapField(key, value, spec, drop);
  const check = CHOICES.get(key);
  if (check === undefined) return deferNow("typed policy field");
  if (check(value)) return { errors: [] };
  if (key === "Publish-mode" || key === "Prod-remote")
    return {
      errors: [`${key}: invalid value ${pyRepr(value)} (see references/repo-policy.md)`],
    };
  return { errors: [`${key}: invalid value (see references/repo-policy.md)`] };
}

// Without character classes, Python's glob compiler only emits escaped literals and fixed
// wildcard fragments. The exclusions must also round-trip as a single High risk glob.
const printableGlob = re(String.raw`^[!-~]+\Z`);
const exclusionGlobs: Check = (value) =>
  Array.isArray(value) &&
  value.every(
    (glob) =>
      typeof glob === "string" &&
      printableGlob.test(glob) &&
      !glob.includes("\\") &&
      cleanGlob(glob) &&
      splitItems(glob)[0] === glob,
  );

const dispatchReviewOptions = {
  ...MAPS.get("Review-options"),
  auto_activating_exclude: exclusionGlobs,
  cross_family_high_risk: (value: unknown) => flag(value) || value === "strict",
};

/** Dispatch validates these fields for compatibility and cap reads. It neither matches landing
 * risk paths nor selects reviewers, so the activation and exclusion rules need no evaluation. */
export function dispatchPolicyField(key: string, value: string, dir: string): Field {
  if (key === "High risk") {
    for (const item of splitItems(value)) riskItem(item, dir, true);
    return { errors: [] };
  }
  if (key === "Review-options") return mapField(key, value, dispatchReviewOptions);
  return parseField(key, value, dir);
}
