const CONTEXT = 3;
const NO_NEWLINE = "\\ No newline at end of file";

// Lines keep their terminator, so a missing final newline is a real, visible difference.
function splitKeepingNewlines(text: string): string[] {
  const lines: string[] = [];
  let start = 0;
  for (let index = text.indexOf("\n"); index !== -1; index = text.indexOf("\n", start)) {
    lines.push(text.slice(start, index + 1));
    start = index + 1;
  }
  if (start < text.length) lines.push(text.slice(start));
  return lines;
}

function hunkRange(start: number, length: number): string {
  return length === 0 ? `${start},0` : `${start + 1},${length}`;
}

function render(prefix: string, line: string): string {
  return line.endsWith("\n") ? prefix + line : `${prefix}${line}\n${NO_NEWLINE}\n`;
}

// Exact single-hunk unified diff (shared prefix and suffix trimmed, 3 context lines); applies
// with `patch -p1` or `git apply` when the path is relative. `null` before means a new file.
export function unifiedDiff(path: string, before: string | null, after: string): string {
  if (before === after) return "";
  const a = splitKeepingNewlines(before ?? "");
  const b = splitKeepingNewlines(after);
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head += 1;
  let tailA = a.length;
  let tailB = b.length;
  while (tailA > head && tailB > head && a[tailA - 1] === b[tailB - 1]) {
    tailA -= 1;
    tailB -= 1;
  }
  const from = Math.max(0, head - CONTEXT);
  const toA = Math.min(a.length, tailA + CONTEXT);
  const toB = tailB + (toA - tailA);
  const out = [
    `--- ${before === null ? "/dev/null" : `a/${path}`}\n`,
    `+++ b/${path}\n`,
    `@@ -${hunkRange(from, toA - from)} +${hunkRange(from, toB - from)} @@\n`,
  ];
  for (const line of a.slice(from, head)) out.push(render(" ", line));
  for (const line of a.slice(head, tailA)) out.push(render("-", line));
  for (const line of b.slice(head, tailB)) out.push(render("+", line));
  for (const line of a.slice(tailA, toA)) out.push(render(" ", line));
  return out.join("");
}
