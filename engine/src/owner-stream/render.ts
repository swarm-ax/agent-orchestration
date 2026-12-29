import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { pythonRegex } from "../parity/regex.ts";
import { writePrivate } from "./projector.ts";
import type { OwnerEntry } from "./projector.ts";

export type RenderOptions = {
  entries: OwnerEntry[];
  standingFiles: string[];
  handoff: string;
  nowMs: number;
  stateRoot: string;
  key: string;
  inlineTokenLimit?: number;
};
export type RenderResult = { text: string; truncated: boolean; handoffPath?: string };
const tokens = (text: string): number => Math.ceil(Buffer.byteLength(text, "utf8") / 4);
function entryText(entry: OwnerEntry): string {
  return `## ${new Date(entry.ts).toISOString()} (${entry.sender})\n${entry.text}\n${entry.anchor ? `Anchor: ${entry.anchor}\n` : ""}`;
}
export function render(options: RenderOptions): RenderResult {
  const standing: string[] = [];
  const mtimes: number[] = [];
  for (const file of options.standingFiles) {
    try {
      const text = readFileSync(file, "utf8");
      const mtime = statSync(file).mtimeMs;
      standing.push(`## standing_file: ${file}\n${text}\n`);
      mtimes.push(mtime);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "EACCES" && code !== "EPERM") throw error;
    }
  }
  const advisory = mtimes.length
    ? ""
    : "advisory: No readable standing_files; all owner messages are retained.\naction: Configure a readable standing file to establish a cutoff.\n";
  const cutoff = mtimes.length
    ? Math.min(options.nowMs - 2 * 3_600_000, Math.max(...mtimes))
    : -Infinity;
  const entries = options.entries
    .filter((e) => e.untimestamped === true || e.ts > cutoff)
    .toSorted((a, b) => a.ts - b.ts)
    .map(entryText);
  const fixed = [advisory, ...standing, options.handoff].filter(Boolean).join("\n");
  const full = [fixed, ...entries].filter(Boolean).join("\n");
  const limit = options.inlineTokenLimit ?? 4000;
  if (tokens(full) <= limit) return { text: full, truncated: false };
  if (!pythonRegex("^[a-zA-Z0-9_-]+$").test(options.key))
    throw new Error(
      "Invalid owner-stream key.\naction: Use only letters, digits, underscores and hyphens.",
    );
  const path = join(options.stateRoot, "owner-stream", `${options.key}.handoff.md`);
  writePrivate(path, full);
  const header = `TRUNCATED_INLINE\nadvisory: Full owner-stream package saved to ${path}.\naction: Read ${path} and update standing_files.\n`;
  const selected: string[] = [];
  for (const entry of entries.toReversed()) {
    if (tokens([header, ...selected, entry].join("\n")) > limit) break;
    selected.unshift(entry);
  }
  return { text: [header, ...selected].join("\n"), truncated: true, handoffPath: path };
}
