// Line-level helpers for policy.ts: Python repr, fence tracking and the AGENTS.md section.
import { pythonRegex } from "../parity/regex.ts";

const re = (source: string) => pythonRegex(source, "i");
const fenceOpen = pythonRegex(String.raw`^\s{0,3}(` + "`{3,}|~{3,})");
const fenceClose = pythonRegex(String.raw`^\s{0,3}(` + "`{3,}|~{3,})" + String.raw`\s*$`);
const orchestrationHeading = re(String.raw`^##\s+Orchestration(?:\s+#+)?\s*$`);
const sectionEnd = pythonRegex(String.raw`^#{1,2}\s+`);
const keyedBullet = pythonRegex(String.raw`^[-*]\s+[^:\n]+?:`);
// Colon-free lines never match; skipping them avoids the lazy group rescan per whitespace split.
export const isKeyedBullet = (line: string): boolean =>
  line.includes(":") && keyedBullet.test(line);
const unprintable = pythonRegex(String.raw`[\p{C}\p{Zl}\p{Zp}]|(?! )\p{Zs}`);

/** Python `repr()` of a string. */
export function pyRepr(text: string): string {
  const quote = text.includes("'") && !text.includes('"') ? '"' : "'";
  const named: Record<string, string> = {
    "\\": "\\\\",
    "\t": "\\t",
    "\n": "\\n",
    "\r": "\\r",
    [quote]: `\\${quote}`,
  };
  let body = "";
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    const width = code < 0x100 ? 2 : code < 0x10000 ? 4 : 8;
    const prefix = width === 2 ? "\\x" : width === 4 ? "\\u" : "\\U";
    const escaped = unprintable.test(char) ? prefix + code.toString(16).padStart(width, "0") : char;
    body += named[char] ?? escaped;
  }
  return quote + body + quote;
}

function fenceAfter(fence: string | undefined, line: string): string | undefined {
  if (fence === undefined) return fenceOpen.exec(line)?.[1];
  const close = fenceClose.exec(line)?.[1];
  return close !== undefined && close[0] === fence[0] && close.length >= fence.length
    ? undefined
    : fence;
}

/** Lines outside fences; an opening fence reads as a blank line. */
export function* policyText(lines: readonly string[]): Generator<string> {
  let fence: string | undefined;
  for (const line of lines) {
    const inside = fence !== undefined;
    fence = fenceAfter(fence, line);
    if (!inside) yield fence === undefined ? line : "";
  }
}

export function agentsSection(lines: readonly string[]): string[] | undefined {
  let section: string[] | undefined;
  let fence: string | undefined;
  for (const line of lines) {
    const inside = fence !== undefined;
    fence = fenceAfter(fence, line);
    if (!inside && fence === undefined && section && sectionEnd.test(line)) return section;
    if (!inside && fence === undefined && !section && orchestrationHeading.test(line)) section = [];
    else section?.push(line);
  }
  return section;
}
