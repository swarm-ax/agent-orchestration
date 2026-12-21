import { spawnSync } from "node:child_process";
import { lstatSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

import { pythonRegex } from "../../parity/regex.ts";
import { deferNow } from "./types.ts";

// Only these keys are ported; any other bullet (typed JSON, review and retro settings) defers.
const KEYS = new Map(
  "Implement,Review,PR,Land,Evidence,Verification,Checkpoints,Conversations,Surface"
    .split(",")
    .map((key) => [key.toLowerCase(), key]),
);
const fence = pythonRegex(String.raw`^\s{0,3}(\x60{3,}|~{3,})`);
const bullet = pythonRegex(String.raw`^[-*]\s+([^:\n]+?):\s*(.*)$`);
const nested = pythonRegex(String.raw`^[ \t]+[-*+]\s+|^\+\s+`);
const indented = pythonRegex(String.raw`^[ \t]+\S`);
const dash = pythonRegex(String.raw`^[-*]\s+`);
const heading = pythonRegex(String.raw`^#{1,6}\s+`);
const newline = pythonRegex(String.raw`\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]`);
// Retro and review-gate text carries structural rules that stay in Python.
const gated = pythonRegex(String.raw`retro|review[\s_*\x60-]*(signal|attest|options)`, "i");
const nonNumeric = pythonRegex(String.raw`NaN|Infinity|[0-9][.eE]`);
const orchestration = pythonRegex(String.raw`^##\s+Orchestration`, "im");

export type Policy = { found: boolean; source: string; fields: Map<string, string> };

function addBullet(fields: Map<string, string>, line: string): string {
  const match = bullet.exec(line);
  const key = KEYS.get((match?.[1] ?? "").trim().toLowerCase());
  const value = (match?.[2] ?? "").trim();
  if (key === undefined || fields.has(key) || value === "") deferNow("policy diagnostic");
  fields.set(key, value);
  return key;
}

/** `_parse_policy_bullets` for well-formed sections; every diagnostic path defers instead. */
function parseFields(text: string): Map<string, string> {
  const fields = new Map<string, string>();
  let last: string | undefined;
  for (const line of text.replace("\ufeff", "").split(newline)) {
    if (fence.test(line) || nested.test(line)) deferNow("policy diagnostic");
    else if (line.trim() === "" || heading.test(line)) last = undefined;
    else if (indented.test(line)) {
      if (last === undefined) deferNow("policy diagnostic");
      fields.set(last, `${fields.get(last)} ${line.trim()}`);
    } else if (dash.test(line)) last = addBullet(fields, line);
    else {
      last = undefined;
      if (fields.size > 0) deferNow("policy diagnostic");
    }
  }
  return fields;
}

function read(path: string, strict: boolean): string | undefined {
  let info;
  try {
    info = statSync(path);
  } catch (error) {
    // Only a truly absent path is "no policy"; dangling links and ENOTDIR are Python read errors.
    const absent = (error as NodeJS.ErrnoException).code === "ENOENT";
    if (absent && lstatSync(path, { throwIfNoEntry: false }) === undefined) return undefined;
    return deferNow("unreadable policy file");
  }
  if (!info.isFile() || (info.mode & 0o444) === 0) deferNow("unreadable policy file");
  try {
    return new TextDecoder("utf-8", { fatal: strict }).decode(readFileSync(path));
  } catch {
    return deferNow("policy is not valid UTF-8");
  }
}

/** Read `.agents/orchestration.md`; AGENTS.md sections and any malformed policy defer to Python. */
export function loadPolicy(dir: string, strict: boolean): Policy {
  if (orchestration.test(read(join(dir, "AGENTS.md"), false) ?? ""))
    deferNow("AGENTS.md carries an Orchestration section");
  const text = read(join(dir, ".agents", "orchestration.md"), strict);
  if (text === undefined) return { found: false, source: "", fields: new Map() };
  if (gated.test(text)) deferNow("policy mentions retro or review-gate settings");
  return { found: true, source: ".agents/orchestration.md", fields: parseFields(text) };
}

/** Git checkout root of `cwd`, or `cwd` itself outside a checkout (`_default_repo_dir`). */
export function checkoutRoot(cwd: string): string {
  const absolute = resolve(cwd);
  const top = spawnSync("git", ["rev-parse", "--show-toplevel"], {
    cwd: absolute,
    encoding: "utf8",
  });
  const root = top.status === 0 ? top.stdout.trim() : "";
  return statSync(root, { throwIfNoEntry: false })?.isDirectory() === true ? root : absolute;
}

const COUNTS = ["orchestrator_min_phases", "orchestrator_min_children", "orchestrator_min_hours"];
const FLAGS = [
  "delegate_high_risk",
  "orchestrator_on_stacked",
  "orchestrator_on_other_repo",
  "orchestrator_on_owner_steers",
];

/** `Surface` JSON: the option map, or `null` when Python would call it invalid. Unknown options defer. */
export function parseSurface(raw: string): Map<string, number | boolean> | null {
  if (nonNumeric.test(raw)) deferNow("Surface needs Python json number semantics");
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const options = new Map<string, number | boolean>();
  for (const [key, item] of Object.entries(value)) {
    if (!COUNTS.includes(key) && !FLAGS.includes(key)) deferNow("unknown Surface option");
    const count =
      typeof item === "number" && Number.isSafeInteger(item) && item > 0 && item <= 2 ** 31 - 1;
    if (COUNTS.includes(key) ? !count : typeof item !== "boolean") return null;
    options.set(key, item as number | boolean);
  }
  return options;
}
