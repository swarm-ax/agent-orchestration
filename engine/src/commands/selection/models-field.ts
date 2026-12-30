import { existsSync } from "node:fs";
import { dirname, join } from "node:path";

import { pyRepr } from "../../core/entry.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { catalogModels, Defer, loadCatalog } from "../../reviewer-selection/entry.ts";
import { skillFile } from "./io.ts";
import type { Field } from "./policy-fields.ts";
import { deferNow } from "./types.ts";

const re = (source: string) => pythonRegex(source);
const edges = re(String.raw`^\s+|(?<!\s)\s+$`);
const strip = (text: string) => text.split(edges).join("");
const link = re(String.raw`!?\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)`);

function balancedNote(note: string): boolean {
  if (!note.startsWith("(") || !note.endsWith(")")) return false;
  let depth = 0;
  for (const char of note.slice(1, -1)) {
    depth += char === "(" ? 1 : char === ")" ? -1 : 0;
    if (depth < 0) return false;
  }
  return depth === 0;
}

type Validation = {
  families: readonly string[];
  checkNote: (note: string) => string[];
};

const example = "example: Models: ui → family:anthropic";
const familyName = re(String.raw`^[a-zA-Z0-9_-]+\Z`);
const itemPattern = re(String.raw`^(.*?)\s*(?:→|->)\s*(.+)$`);
const familyPattern = re(String.raw`^family:([A-Za-z0-9_-]+)(?:\s*(.*))?$`);

function modelItem(item: string, families: readonly string[]) {
  const match = itemPattern.exec(item);
  if (!match) return {};
  const task = strip(match[1] ?? "");
  const rhs = strip(match[2] ?? "");
  if (!task) return { error: `missing task type before '→' in ${pyRepr(item)} (${example})` };
  const family = familyPattern.exec(rhs);
  if (!family)
    return rhs.toLowerCase().startsWith("family:")
      ? { error: `invalid family spec in ${pyRepr(item)} (${example})` }
      : {};
  const name = (family[1] ?? "").toLowerCase();
  if (families.length && !families.includes(name))
    return { error: `unknown family ${pyRepr(name)} (known: ${families.join(", ")}; ${example})` };
  const note = strip(family[2] ?? "");
  if (note && !balancedNote(note))
    return {
      error: `unexpected trailing text ${pyRepr(note)} in ${pyRepr(item)} (wrap notes in parentheses; ${example} (note))`,
    };
  return { rendered: `${task} → family:${name}`, note: note ? strip(note.slice(1, -1)) : "" };
}

export function models(items: string[], validation?: Validation): Field {
  const compact: string[] = [];
  const full: string[] = [];
  const errors: string[] = [];
  const notes: string[] = [];
  let free = false;
  for (const item of items) {
    const entry = modelItem(item, validation?.families ?? []);
    if (validation === undefined && (entry.rendered === undefined || link.test(item)))
      deferNow(
        entry.error?.startsWith("unexpected trailing") === true && !link.test(item)
          ? "Models note"
          : "Models diagnostics or links",
      );
    if (entry.error !== undefined) errors.push(`Models: ${entry.error}`);
    else if (entry.rendered === undefined) free = true;
    else {
      compact.push(entry.rendered);
      full.push(entry.rendered + (entry.note ? ` (${entry.note})` : ""));
      if (entry.note !== "") notes.push(entry.note);
    }
  }
  if (free)
    return { errors: [...errors, `Models: free-text format is not supported (${example})`] };
  return {
    errors: [...errors, ...notes.flatMap((note) => validation?.checkNote(note) ?? [])],
    list: [compact, full],
  };
}

export function bundledFamilies(assetsPath: string): string[] {
  const local = join(dirname(assetsPath), "catalog.local.yaml");
  if (existsSync(local)) deferNow("Models catalog validation");
  try {
    const catalog = loadCatalog(skillFile("catalog.yaml"), assetsPath, () => undefined);
    const families = catalogModels(catalog).flatMap((model) => {
      const family = model.get("family");
      if (family === undefined || family === "") return [];
      if (typeof family !== "string" || !familyName.test(family))
        return deferNow("Models catalog validation");
      return [family.toLowerCase()];
    });
    return [...new Set(families)].sort();
  } catch (error) {
    if (error instanceof Defer) deferNow("Models catalog validation");
    throw error;
  }
}
