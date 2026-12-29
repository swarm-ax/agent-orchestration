// A flattened forge URL (`https:-github.com-o-r-pull-42`) is the ledger's key for a URL `--ref`.
// Its `/` are gone, so a row written from it names no verified repository. It is refused as input
// to a writer, and printed commands name the URL it came from instead.
import { shellQuote } from "../../commands-dispatch/pycompat.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { cleanRef } from "../../projection/clean-ref.ts";
import { fetchedRepositories } from "../ledger/forge-ref.ts";
import type { Where } from "../ledger/log-repo.ts";

const FLAT = pythonRegex(String.raw`^https?:-`, "i");
const WEB = pythonRegex(String.raw`^\s*https?://`, "i");
const NUMBER = pythonRegex(String.raw`-([0-9]{1,9})$`);
const ROUTES = ["pull", "issues", "-/merge_requests", "-/issues", "merge_requests"];
const PLACEHOLDER = "<PR-or-issue-URL>";

/** The commands that write ledger rows under `--ref`. */
const WRITERS = new Set(
  (
    "defer dispatch-check escalate exhaust failure followups handback land-check launch log " +
    "pause resume review-round scope select"
  ).split(" "),
);

const isFlatRef = (ref: string): boolean => !WEB.test(ref) && FLAT.test(cleanRef(ref) ?? "");

/** The one URL a fetch remote of `dirs` proves for a flattened label, or undefined. */
function originalUrl(ref: string, dirs: readonly Where[]): string | undefined {
  const label = (cleanRef(ref) ?? "").toLowerCase();
  const number = NUMBER.exec(label)?.[1];
  // A 64-character label may have lost the end of its number.
  if (number === undefined || label.length >= 64) return undefined;
  for (const where of dirs) {
    let repos: Set<string>;
    try {
      repos = fetchedRepositories(where);
    } catch {
      continue;
    }
    const found: string[] = [];
    for (const repo of repos)
      for (const route of ROUTES) {
        const url = `https://${repo}/${route}/${number}`;
        if (cleanRef(url)?.toLowerCase() === label) found.push(url);
      }
    if (found.length === 1) return found[0];
  }
  return undefined;
}

/**
 * `ref` as an agent may pass it back: the URL a fetch remote proves for a flattened label, else
 * `ref` itself, which every writer refuses.
 */
export function safeRef(ref: string, dir?: unknown): string {
  if (!isFlatRef(ref)) return ref;
  const cwd = typeof dir === "string" && dir !== "" ? dir : process.cwd();
  return originalUrl(ref, [{ cwd, env: process.env }]) ?? ref;
}

/** The value of a `--name`, `--name=value` or accepted abbreviation at `argv[at]`. */
function valueAt(
  argv: readonly string[],
  at: number,
  name: string,
): { value: string; index: number; prefix: string } | undefined {
  const token = argv[at] ?? "";
  const equals = token.indexOf("=");
  const flag = equals < 0 ? token : token.slice(0, equals);
  if (flag.length < 3 || !name.startsWith(flag)) return undefined;
  if (equals >= 0)
    return { value: token.slice(equals + 1), index: at, prefix: token.slice(0, equals + 1) };
  const value = argv[at + 1];
  return value === undefined ? undefined : { value, index: at + 1, prefix: "" };
}

/** The command of `argv`, past a leading `--harness`. */
function commandAt(argv: readonly string[]): number {
  let at = 0;
  while ((argv[at] ?? "").startsWith("--h")) at += argv[at]?.includes("=") === true ? 1 : 2;
  return at;
}

const readOnly = (command: string, argv: readonly string[]): boolean =>
  argv.includes("--help") ||
  argv.includes("-h") ||
  (command === "handback" && argv.some((arg) => arg.split("=")[0] === "--query"));

/**
 * The refusal of a ledger writer given a flattened `--ref`, or undefined. It runs before any
 * handler, lock or idempotency record, so nothing is written.
 */
export function flatRefRefusal(
  argv: readonly string[],
  where: Where = { cwd: process.cwd(), env: process.env },
): string | undefined {
  const start = commandAt(argv);
  const command = argv[start] ?? "";
  if (!WRITERS.has(command) || readOnly(command, argv)) return undefined;
  const fixed = [...argv];
  const dirs: Where[] = [];
  const flat: { value: string; index: number; prefix: string }[] = [];
  for (let at = start + 1; at < argv.length && argv[at] !== "--"; at++) {
    const ref = valueAt(argv, at, "--ref");
    if (ref !== undefined && isFlatRef(ref.value)) flat.push(ref);
    const dir = valueAt(argv, at, "--repo-dir") ?? valueAt(argv, at, "--repo");
    if (dir !== undefined && dir.value.includes("/")) dirs.push({ cwd: dir.value, env: where.env });
  }
  const first = flat[0];
  if (first === undefined) return undefined;
  let known = true;
  for (const ref of flat) {
    const url = originalUrl(ref.value, [...dirs, where]);
    known &&= url !== undefined;
    fixed[ref.index] = ref.prefix + (url ?? PLACEHOLDER);
  }
  const hint = known
    ? ""
    : ` (replace ${PLACEHOLDER} with the original URL, e.g. https://HOST/OWNER/REPO/pull/N)`;
  return (
    `error: --ref ${shellQuote(first.value)} is a flattened ledger label, not a forge ref; ` +
    `nothing was written\n` +
    `action: run orch.py ${fixed.map(shellQuote).join(" ")}${hint}\n`
  );
}
