import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { pythonRegex } from "../parity/regex.ts";
import { guardPath, sealGuard, withScopeLock } from "./guard.ts";
import { writePrivate } from "./projector.ts";
import type { OwnerEntry, Quality } from "./projector.ts";

export type RenderOptions = {
  entries: OwnerEntry[];
  quality?: Quality | undefined;
  standingFiles: string[];
  handoff: string;
  nowMs: number;
  stateRoot: string;
  key: string;
  epoch?: string;
  inlineTokenLimit?: number;
  inlineCharLimit?: number;
};
export type RenderResult = { text: string; truncated: boolean; handoffPath?: string };
const tokens = (text: string): number => Math.ceil(Buffer.byteLength(text, "utf8") / 4);
function entryText(entry: OwnerEntry): string {
  return `## ${new Date(entry.ts).toISOString()} (${entry.sender})\n${entry.text}\n${entry.anchor ? `Anchor: ${entry.anchor}\n` : ""}`;
}
export function render(options: RenderOptions): RenderResult {
  const standing: string[] = [];
  const mtimes: number[] = [];
  const missing: string[] = [];
  for (const file of options.standingFiles) {
    try {
      const text = readFileSync(file, "utf8");
      const mtime = statSync(file).mtimeMs;
      standing.push(`## standing_file: ${file}\n${text}\n`);
      mtimes.push(mtime);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      missing.push(`action: Make standing file readable: ${file} (${code ?? "READ_ERROR"}).`);
    }
  }
  const advisory = mtimes.length
    ? ""
    : "advisory: No readable standing_files.\naction: Configure a readable standing file to establish a cutoff.\n";
  const cutoff = mtimes.length
    ? Math.min(options.nowMs - 2 * 3_600_000, Math.max(...mtimes))
    : -Infinity;
  const quality = options.quality;
  const quarantine = options.entries.filter((e) => e.sender === "unknown");
  const status = streamStatus(quality, missing.length, quarantine.length);
  const recent: OwnerEntry[] = options.entries.filter(
    (e) => e.sender !== "unknown" && (e.untimestamped === true || e.ts > cutoff),
  );
  const entries = recent.toSorted((a, b) => a.ts - b.ts).map(entryText);
  const warnings = [...(quality?.warnings ?? []), ...missing];
  const fixed = [status, ...warnings, advisory, ...standing, options.handoff]
    .filter(Boolean)
    .join("\n");
  const quarantined = quarantine.length
    ? ["# Unknown authorship quarantine", ...quarantine.map(entryText)]
    : [];
  const full = [fixed, ...entries, ...quarantined].filter(Boolean).join("\n");
  return renderInline(options, full, entries, status, warnings);
}

function streamStatus(
  quality: Quality | undefined,
  missingStandingFiles: number,
  quarantinedCount: number,
): string {
  const completeness = missingStandingFiles
    ? "incomplete"
    : (quality?.completeness ?? "incomplete");
  const authorship = quality?.authorship ?? "unverified";
  return [
    `completeness: ${completeness}\nauthorship: ${authorship}`,
    `unknown: ${quality?.unknown ?? quarantinedCount}\nskipped: ${quality?.skipped ?? 0}\ncorrupt: ${quality?.corrupt ?? 0}\ntruncated: ${quality?.truncated ?? 0}`,
    ...(completeness === "complete" ? [] : ["WARNING: INCOMPLETE_OWNER_STREAM"]),
  ].join("\n");
}

function renderInline(
  options: RenderOptions,
  full: string,
  entries: string[],
  status: string,
  warnings: string[],
): RenderResult {
  const limit = options.inlineTokenLimit ?? 4000;
  const fits = (text: string) =>
    tokens(text) <= limit && text.length <= (options.inlineCharLimit ?? Infinity);
  const { stateRoot, key, epoch, nowMs } = options;
  guardPath(stateRoot, key);
  const inline = fits(full);
  const path = join(
    stateRoot,
    "owner-stream",
    `${key}.${epoch === undefined ? "preview" : "handoff"}.md`,
  );
  if (epoch !== undefined) sealGuard(stateRoot, key, epoch, path, nowMs, full);
  if (inline) return { text: full, truncated: false };
  if (epoch === undefined) withScopeLock(stateRoot, key, () => writePrivate(path, full));
  const header = `${status}\n${warnings.filter((line) => line.startsWith("action:")).join("\n")}\nTRUNCATED_INLINE\nadvisory: Full owner-stream package saved to ${path}.\naction: Read ${path} and update standing_files.\n`;
  const questionLines: string[] = [];
  let inQuestions = false;
  for (const line of options.handoff.split("\n")) {
    if (pythonRegex("^#{1,6}\\s+open questions", "i").test(line)) inQuestions = true;
    else if (pythonRegex("^#{1,6}\\s+").test(line)) inQuestions = false;
    if (inQuestions || pythonRegex("[?¿]").test(line)) questionLines.push(line);
  }
  const questionBlock = questionLines.join("\n");
  const questions = fits([header, entries.at(-1) ?? "", questionBlock].join("\n"))
    ? questionBlock
    : "";
  const selected: string[] = [];
  for (const entry of entries.toReversed()) {
    if (!fits([header, ...selected, entry, questions].join("\n"))) break;
    selected.unshift(entry);
  }
  return {
    text: [header, ...selected, questions].filter(Boolean).join("\n"),
    truncated: true,
    handoffPath: path,
  };
}
