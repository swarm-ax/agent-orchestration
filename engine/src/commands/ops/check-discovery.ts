import { pyRepr } from "../../core/entry.ts";
import {
  diffDiscovery,
  discoveryPairs,
  isPyTruthy,
  isT3Discovery,
  loadDiscovery,
  type DiscoveryDiff,
  type DiscoveryOptionDiff,
} from "../../outcomes/capabilities.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { pyIsPrintable } from "../landing/forge/forge-text.ts";
import { deferNow, type SelectionResult } from "../selection/types.ts";
import { rejected } from "./check-data.ts";
import { fromCwd, readBounded, textOf } from "./files.ts";
import type { OpsContext } from "./result.ts";

const CAP = 10;
const NON_ASCII = pythonRegex(String.raw`[^\x00-\x7f]`);
const NON_STD_JSON = pythonRegex(String.raw`\b(?:NaN|Infinity)\b`);

const hasAltLineBreak = (text: string): boolean =>
  text.includes("\u000b") ||
  text.includes("\u000c") ||
  text.includes("\u001c") ||
  text.includes("\u001d") ||
  text.includes("\u001e") ||
  text.includes("\u0085") ||
  text.includes("\u2028") ||
  text.includes("\u2029");

const showEntry = (entry: string): string => (pyIsPrintable(entry) ? entry : pyRepr(entry));
const capLines = (items: string[], full: boolean): string[] =>
  full || items.length <= CAP
    ? items
    : [...items.slice(0, CAP), `… ${String(items.length - CAP)} more (rerun with --full)`];

function formatOptionDiff(entry: DiscoveryOptionDiff): string {
  const before = entry.before !== null ? entry.before.join(", ") : "unreported";
  const after = entry.after !== null ? entry.after.join(", ") : "unreported";
  return `${entry.model} (${before === "" ? "none" : before} -> ${after === "" ? "none" : after})`;
}

export function discoveryDriftLines(drift: DiscoveryDiff | undefined, full: boolean): string[] {
  if (drift === undefined) return [];
  const lines: string[] = [];
  const sections: readonly (readonly [string, readonly string[]])[] = [
    ["new models", drift.new_models],
    ["removed models", drift.removed_models],
    ["changed efforts", drift.changed_efforts.map(formatOptionDiff)],
    ["changed tiers", drift.changed_tiers.map(formatOptionDiff)],
    ["broken fields", drift.broken_fields],
  ];
  for (const [label, entries] of sections) {
    for (const entry of entries) lines.push(`advisory: discovery ${label}: ${showEntry(entry)}`);
  }
  return capLines(lines, full);
}

const availablePairsText = (text: string): string[] =>
  text
    .replaceAll("\r\n", "\n")
    .replaceAll("\r", "\n")
    .split("\n")
    .flatMap((line) => (line.split("#", 1)[0] ?? "").split(","))
    .map((part) => part.trim())
    .filter((part) => part !== "");

const t3ChildSupported = (provider: Readonly<Record<string, unknown>>): boolean =>
  provider.canRunChildTask !== false &&
  !isPyTruthy(provider.disabled) &&
  provider.enabled !== false &&
  provider.canRunChildTask === true;

function discoveryOffers(
  snapshot: unknown,
  source: string,
): { ok: true; pairs: string[] } | { ok: false; error: string } {
  const pairs = discoveryPairs(snapshot, t3ChildSupported);
  if (isT3Discovery(snapshot) && pairs.length === 0)
    return {
      ok: false,
      error: `${source} (capabilities JSON lists no provider that can run a child task)`,
    };
  return { ok: true, pairs };
}

function rejectLoaded(flag: string, error: string, text: string): SelectionResult {
  if (error.endsWith("(not valid JSON)") && NON_STD_JSON.test(text))
    deferNow("non-standard JSON token in discovery file needs Python");
  return rejected(flag, error);
}

export function readDiscoveryText(
  ctx: OpsContext,
  path: string,
  flag: string,
  maxBytes: number,
): string | SelectionResult {
  const read = readBounded(fromCwd(ctx.cwd, path), maxBytes);
  if (read === "directory" || read === "error") return rejected(flag, path);
  if (read === "special" || read.length > maxBytes)
    deferNow("a large or special discovery file needs Python");
  const text = textOf(read, maxBytes);
  if (text === undefined) return rejected(flag, path);
  if (text.startsWith("\uFEFF") || hasAltLineBreak(text))
    deferNow("discovery file BOM or line break needs Python");
  return text;
}

export function expandDiscovery(
  ctx: OpsContext,
  path: string,
  text: string,
  previous: string | undefined,
  maxBytes: number,
): { pairs: string[]; drift: DiscoveryDiff | undefined } | SelectionResult {
  const loaded = loadDiscovery(path, text, previous === undefined);
  if (!loaded.ok) return rejectLoaded("--available", loaded.error, text);
  if (loaded.snapshot === null) {
    const pairs = availablePairsText(text);
    if (pairs.some((pair) => NON_ASCII.test(pair)))
      deferNow("non-ASCII discovery offer needs Python");
    return { pairs, drift: undefined };
  }
  const offers = discoveryOffers(loaded.snapshot, path);
  if (!offers.ok) return rejected("--available", offers.error);
  if (offers.pairs.some((pair) => NON_ASCII.test(pair)))
    deferNow("non-ASCII discovery offer needs Python");
  if (previous === undefined) return { pairs: offers.pairs, drift: undefined };
  const prevText = readDiscoveryText(ctx, previous, "--previous-discovery", maxBytes);
  if (typeof prevText !== "string") return prevText;
  const baseline = loadDiscovery(previous, prevText, false);
  if (!baseline.ok) return rejectLoaded("--previous-discovery", baseline.error, prevText);
  const baseOffers = discoveryOffers(baseline.snapshot, previous);
  if (!baseOffers.ok) return rejected("--previous-discovery", baseOffers.error);
  return { pairs: offers.pairs, drift: diffDiscovery(baseline.snapshot, loaded.snapshot) };
}

export type { DiscoveryDiff };
