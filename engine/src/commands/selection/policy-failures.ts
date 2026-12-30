import { pyRepr } from "../../core/entry.ts";
import { strip } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { splitItems, type Field } from "./policy-fields.ts";
import { deferNow } from "./types.ts";

const example = "example: Known failures: /ETIMEDOUT/ => rerun";
const delimited = pythonRegex(String.raw`^/(?:\\.|[^\\/])*/`);
const atom = String.raw`(?:\^|\$|\||\\[bB]|(?:[^\\()\[\]{}*+?^$|]|\\[\\/.()\[\]{}*+?^$|\-dswDSW])[*+?]?)`;
const supported = pythonRegex(String.raw`^(?:${atom}|\(\?:${atom}*\)[*+?]?)*\Z`);
const quoted = pythonRegex("^`([^`]*)`\\Z");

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
  if (!supported.test(lhs.slice(1, -1).replaceAll("\\/", "/")))
    deferNow("Known failures diagnostics or Python re");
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
