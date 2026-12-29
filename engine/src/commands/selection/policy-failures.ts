import { pyRepr } from "../../core/entry.ts";
import { strip } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { splitItems, type Field } from "./policy-fields.ts";
import { deferNow } from "./types.ts";

const example = "example: Known failures: /ETIMEDOUT/ => rerun";
const delimited = pythonRegex(String.raw`^/(?:\\.|[^\\/])*/`);
const quoted = pythonRegex("^`([^`]*)`\\Z");
// One token of a regex Python and the engine compile alike: an escape, a class without what `re`
// warns about, a group opening, a repeat or a single character.
const escaped = String.raw`\\[\\/.()\[\]{}*+?^$|\-dswDSW]`;
const member = String.raw`(?:[A-Za-z0-9]-[A-Za-z0-9]|[^\\\[\]&~|^-]|${escaped})`;
const name = pythonRegex(String.raw`^\(\?P<([A-Za-z_][A-Za-z0-9_]*)>\Z`);
const token = pythonRegex(
  String.raw`\\[bB]|${escaped}|\[\^?-?${member}+-?\]|\((?:\?(?::|[=!]|<[=!]|P<[A-Za-z_][A-Za-z0-9_]*>))?|(?:[*+?]|\{[0-9]{1,5}(?:,[0-9]{0,5})?\})\??|[^\\\[\]{}]`,
  "g",
);
const span = pythonRegex("([A-Za-z0-9])-([A-Za-z0-9])", "g");
const bounds = pythonRegex(String.raw`^\{([0-9]+),([0-9]+)\}`);
const group = pythonRegex(String.raw`\((?:aq?|[|^])*\)`, "g");
const flat = pythonRegex(String.raw`^(?:aq?|[|^])*\Z`);
const ANCHORS = [String.raw`\b`, String.raw`\B`, "^", "$"];

/** Whether every range of a class, or the bounds of a repeat, are in order. */
function ordered(text: string): boolean {
  if (text.startsWith("["))
    return Array.from(text.replaceAll(String.raw`\-`, "").matchAll(span)).every(
      ([, low = "", high = ""]) => low <= high,
    );
  const [, low, high] = bounds.exec(text) ?? [];
  return high === undefined || Number(low) <= Number(high);
}

/** A token as `a` (an atom), `^` (an anchor), `q` (a repeat), `(`, `)` or `|`. */
function shape(text: string): string {
  if (ANCHORS.includes(text)) return "^";
  const first = text.charAt(0);
  if ("()|".includes(first)) return first;
  return "*+?{".includes(first) ? "q" : "a";
}

/** Whether Python's `re` surely compiles the pattern. */
function supported(source: string): boolean {
  const tokens = Array.from(source.matchAll(token), ([text]) => text);
  if (tokens.join("") !== source || !tokens.every(ordered)) return false;
  const names = new Set<string>();
  for (let at = 0; at < tokens.length; at++) {
    const part = tokens[at] ?? "";
    const named = name.exec(part)?.[1];
    if (named !== undefined) {
      if (names.has(named)) return false;
      names.add(named);
    }
    // Python requires fixed width. Prove it for flat atom sequences and defer other lookbehinds.
    if (part === "(?<=" || part === "(?<!") {
      const end = tokens.indexOf(")", at + 1);
      if (end < 0 || tokens.slice(at + 1, end).some((item) => shape(item) !== "a")) return false;
    }
  }
  let text = tokens.map(shape).join("");
  for (let before = ""; before !== text;) {
    before = text;
    text = text.replaceAll(group, "a");
  }
  return flat.test(text);
}

function entry(item: string): { rendered?: string; error?: string } {
  const literal = delimited.exec(item)?.[0] ?? "";
  const tail = item.slice(literal.length);
  const arrow = tail.indexOf("=>");
  if (arrow < 0) return {};
  const before = strip(tail.slice(0, arrow));
  const lhs = literal || before;
  if (literal && before) return { error: "regex flags unsupported; matching is case-insensitive" };
  if (!lhs.startsWith("/") || !lhs.endsWith("/") || Array.from(lhs).length < 3)
    return { error: `pattern ${pyRepr(lhs)} must be wrapped in /.../` };
  const pattern = lhs.slice(1, -1).replaceAll("\\/", "/");
  if (pattern === "(")
    return {
      error: `invalid regex ${pyRepr(lhs)}: missing ), unterminated subpattern at position 0`,
    };
  if (!supported(pattern)) deferNow("Known failures diagnostics or Python re");
  const action = strip(tail.slice(arrow + 2));
  if (action === "rerun") return { rendered: `${lhs} => rerun` };
  const command = quoted.exec(action)?.[1];
  if (command === undefined)
    return { error: `action ${pyRepr(action)} must be 'rerun' or a backticked command` };
  const trimmed = strip(command);
  if (!trimmed) return { error: `empty command in ${pyRepr(item)}` };
  return { rendered: `${lhs} => \`${trimmed}\`` };
}

export function policyFailures(value: string): Field {
  const rendered: string[] = [];
  const errors: string[] = [];
  let free = false;
  for (const item of splitItems(value, true)) {
    const result = entry(item);
    if (result.error !== undefined) errors.push(result.error);
    else if (result.rendered !== undefined) rendered.push(result.rendered);
    else free = true;
  }
  if (free) errors.push("free-text format is not supported");
  const shown = free ? [] : rendered;
  return {
    errors: errors.map((error) => `Known failures: ${error} (${example})`),
    list: [shown, shown],
  };
}
