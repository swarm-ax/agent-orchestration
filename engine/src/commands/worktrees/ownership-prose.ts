import { pythonRegex } from "../../parity/regex.ts";

// Block structure only as far as telling code from prose needs: list containers, fences and
// indented code, with indents measured from the enclosing list item.
const leading = pythonRegex(String.raw`^[ \t]*`);
const marker = pythonRegex(String.raw`^([-*+]|\d{1,9}[.)])( +|\t|\Z)`);
const fenceOpen = pythonRegex("^(`{3,}(?=[^`]*\\Z)|~{3,})");
const atx = pythonRegex(String.raw`^#{1,6}(?:[ \t]|\Z)`);
const heading = pythonRegex(String.raw`^(?:#{1,6}(?:[ \t]|\Z)|\||(?:[-*_] *){3,}\Z)`);

type State = { items: number[]; fence: { run: string; base: number } | undefined; open: boolean };

function expand(line: string): string {
  const [space = ""] = leading.exec(line) ?? [];
  let width = 0;
  for (const ch of space) width += ch === "\t" ? 4 - (width % 4) : 1;
  return " ".repeat(width) + line.slice(space.length);
}

/** Whether the line is part of the open fence; a line left of its container ends the fence. */
function fenced(state: State, indent: number, rest: string): boolean {
  const { fence } = state;
  if (fence === undefined) return false;
  if (rest !== "" && indent < fence.base) {
    state.fence = undefined;
    return false;
  }
  const [, run] = fenceOpen.exec(rest) ?? [];
  if (indent - fence.base < 4 && run?.startsWith(fence.run) === true && rest.trim() === run)
    state.fence = undefined;
  return true;
}

/** Reads one line's block start at `indent`, entering list items; returns whether it is code. */
function code(state: State, indent: number, rest: string): boolean {
  const base = state.items.at(-1) ?? 0;
  if (indent - base >= 4) return !state.open;
  const [, run] = fenceOpen.exec(rest) ?? [];
  if (run !== undefined) {
    state.fence = { run, base };
    state.open = false;
    return true;
  }
  const [found, bullet, space = ""] = heading.test(rest) ? [] : (marker.exec(rest) ?? []);
  if (found === undefined || bullet === undefined) {
    state.open = !heading.test(rest);
    return false;
  }
  const wide = space.length > 4;
  const content = indent + bullet.length + (wide || space === "" ? 1 : space.length);
  state.items.push(content);
  state.open = false;
  const after = rest.slice(found.length);
  if (wide) return true;
  return after !== "" && code(state, content, after);
}

/** The lines that are not code: what a plan says, as opposed to the examples it shows. */
export function proseLines(plan: string): string[] {
  const state: State = { items: [], fence: undefined, open: false };
  return plan.split("\n").filter((raw) => {
    const line = expand(raw.trimEnd());
    const rest = line.trimStart();
    const indent = line.length - rest.length;
    if (fenced(state, indent, rest)) return false;
    if (rest === "") {
      state.open = false;
      return false;
    }
    // A heading interrupts a paragraph, so one left of a list item ends the list.
    const lazy = state.open && !marker.test(rest) && !fenceOpen.test(rest) && !atx.test(rest);
    while (!lazy && indent < (state.items.at(-1) ?? 0)) state.items.pop();
    return !code(state, indent, rest);
  });
}
