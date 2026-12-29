// Pure validators for policy fields and `_PROCESS_MAPS` options from orch_policy_schema.py.
import { isOpaqueText, pyPrintable } from "../../host/text.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { casefold } from "../../plan-catalog/states.ts";
import { shellWords } from "../shared/shell-words.ts";
import { deferNow, modelledText } from "./types.ts";

const edges = pythonRegex(String.raw`^\s+|(?<!\s)\s+$`);
const strip = (text: string) => text.split(edges).join("");
const outerTicks = pythonRegex("^`([^`]+)`\\Z");

export function retroLandCommand(raw: string): boolean {
  const inner = outerTicks.exec(raw)?.[1];
  const command = inner === undefined ? raw : strip(inner);
  if (command === "" || command.includes("`") || !pyPrintable(command)) return false;
  const argv = shellWords(command);
  return Array.isArray(argv) && (argv[0] ?? "") !== "";
}

export function reviewSignal(value: unknown): boolean {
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
}
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const forgeRepoPattern = pythonRegex(String.raw`^[a-z0-9][a-z0-9-]*/[a-z0-9_.-]+\Z`, "i");
const harnessScopeName = pythonRegex(String.raw`^[A-Za-z0-9][A-Za-z0-9._-]*\Z`);
const isAlnumStart = pythonRegex(String.raw`^[0-9\p{L}]`);

const BOARD_PREFIXES: Readonly<Record<string, readonly string[]>> = {
  "needs-owner": ["needs owner", "needs-owner", "owner decision"],
  "in-progress": ["in progress", "in-progress", "running", "review", "implementing", "queued"],
  pending: [
    "pending",
    "open",
    "opened",
    "backlog",
    "not started",
    "scheduled",
    "observing",
    "waiting",
    "ready",
  ],
  done: [
    "done",
    "closed",
    "complete",
    "completed",
    "landed",
    "merged",
    "cancelled",
    "canceled",
    "aborted",
  ],
  blocked: ["blocked", "failed", "held", "quota"],
};

export const crossFamilyHighRisk = (value: unknown): boolean =>
  typeof value === "boolean" || value === "strict";

export function reviewHarnessScopes(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return Object.entries(value).every(([name, options]) => {
    if (!harnessScopeName.test(name) || !isRecord(options)) return false;
    const keys = Object.keys(options);
    return (
      keys.length === 1 &&
      keys[0] === "cross_family_high_risk" &&
      crossFamilyHighRisk(options.cross_family_high_risk)
    );
  });
}

export function validForgeRepo(value: unknown): boolean {
  if (typeof value !== "string" || !forgeRepoPattern.test(value)) return false;
  const repo = value.split("/")[1];
  return repo !== "." && repo !== "..";
}

export function validStatePrefixes(value: unknown): boolean {
  if (!isRecord(value)) return false;
  for (const [group, prefixes] of Object.entries(value)) {
    if (!Object.hasOwn(BOARD_PREFIXES, group)) return false;
    if (!Array.isArray(prefixes) || prefixes.length === 0) return false;
    for (const prefix of prefixes) {
      if (
        typeof prefix !== "string" ||
        prefix === "" ||
        prefix !== strip(prefix) ||
        !pyPrintable(prefix)
      )
        return false;
      // `pyPrintable` leaves only letters, punctuation and symbols outside ASCII.
      if (!isAlnumStart.test(prefix)) return false;
    }
  }
  const merged = { ...BOARD_PREFIXES, ...(value as Record<string, readonly string[]>) };
  const folded = Object.values(merged).flatMap((group) => group.map(casefold));
  return folded.length === new Set(folded).size;
}

export function validPriorityThreshold(value: unknown): boolean {
  const number =
    typeof value === "object" && value !== null && "\0float" in value
      ? (value as Record<string, unknown>)["\0float"]
      : value;
  return typeof number === "number" && number > 0 && number < 1e100;
}

const CHILD_HEALTH_KEYS = ["window_hours", "cap_closures", "repeat_friction", "escalations"];
const THRESHOLD_KEYS = ["P0", "P1", "P2"];

/** True when a nested option map holds a key Python's `project_options` would drop and warn on. */
export function hasUnknownNestedOption(key: string, record: Record<string, unknown>): boolean {
  if (key === "Supervision" && isRecord(record.child_health))
    return Object.keys(record.child_health).some((name) => !CHILD_HEALTH_KEYS.includes(name));
  if (key === "Board" && isRecord(record.state_prefixes))
    return Object.keys(record.state_prefixes).some((name) => !Object.hasOwn(BOARD_PREFIXES, name));
  if (key === "Priority" && isRecord(record.thresholds))
    return Object.keys(record.thresholds).some((name) => !THRESHOLD_KEYS.includes(name));
  if (key === "Review-options" && isRecord(record.by_harness))
    return Object.values(record.by_harness).some(
      (options) =>
        isRecord(options) && Object.keys(options).some((name) => name !== "cross_family_high_risk"),
    );
  return false;
}

const retroBom = pythonRegex(String.raw`^\ufeff(?=(?:[-*] )?Retro:)`, "gm");
// Emoji blocks full since Unicode 9: symbols to every Python.
const emoji = pythonRegex(String.raw`^[\u{1f300}-\u{1f64f}\u{1f680}-\u{1f6c5}]\Z`);

const unicodeEscape = pythonRegex(String.raw`\\u([0-9a-fA-F]{4})?`, "g");

/** Defers text that a supported Python may read another way, including after JSON unescaping. */
export function settledText(texts: readonly string[]): void {
  const source = texts.join("\n");
  for (const [, digits] of source.matchAll(unicodeEscape)) {
    if (digits === undefined || parseInt(digits, 16) < 0x20) deferNow("text needs Python");
    modelledText(String.fromCharCode(parseInt(digits, 16)));
  }
  const chars = new Set(source.replaceAll(retroBom, "").replaceAll("\r\n", "\n"));
  const settled = (char: string) => char === "\t" || (char > "\x7f" && isOpaqueText(char));
  modelledText(...Array.from(chars).filter((char) => !settled(char) && !emoji.test(char)));
}
