import type { DagObject } from "./dag.ts";

// Orch primitives end with one column-0 `action:` line that carries their decision. Text echoed
// from reports or briefs can contain "action:" anywhere else, so only anchored lines count.
const lines = (text: string): string[] => text.split("\n").map((line) => line.trimEnd());
const actions = (text: string): string[] =>
  lines(text).filter((line) => line.startsWith("action:"));
const isHold = (line: string): boolean => line.startsWith("action: hold");

/** The last non-empty line, when it is a column-0 `action: ` line. */
export function finalAction(text: string): string | undefined {
  const last = lines(text).findLast((line) => line.trim() !== "");
  return last?.startsWith("action: ") === true ? last : undefined;
}

function errorAction(text: string): string | undefined {
  const found = actions(text);
  return found.find(isHold) ?? found.at(-1);
}

/**
 * A hold is the decision of stdout (its final line, so a brief or report that echoes
 * `action: hold` cannot trigger one) or any anchored line of stderr.
 */
export function holds(stdout: string, stderr: string): boolean {
  return isHold(finalAction(stdout) ?? "") || actions(stderr).some(isHold);
}

export function pickAction(stdout: string, stderr: string): string | undefined {
  const errAction = errorAction(stderr);
  const outAction = finalAction(stdout);
  if (
    outAction !== undefined &&
    isHold(outAction) &&
    !(errAction !== undefined && isHold(errAction))
  )
    return outAction;
  return errAction ?? outAction;
}

// A pipe decides; it never lands. These long options of `land-check` queue or merge, so they are
// refused for every pipe form, including argparse abbreviations (`--oper`) and `--flag=value`.
const FORBIDDEN: Readonly<Record<string, readonly string[]>> = {
  "land-check": ["operation", "receipt", "status", "merge-method"],
  // `review-round --land` runs land-check with `--operation merge` in the same process.
  "review-round": ["land", "merge-method"],
};
// Gates whose replay `orch_idempotency.py` revalidates against current state, and only for a ref.
export const REVALIDATED = new Set(["select", "dispatch-check", "review-round", "land-check"]);
const IDEMPOTENCY_KEY = "--idempotency-key";

function toArgv(operation: string, args: DagObject, key?: string): string[] {
  const argv = operation.trim().split(" ").filter(Boolean);
  for (const [k, v] of Object.entries(args)) {
    if (k === "argv" && Array.isArray(v) && v.every((x) => typeof x === "string")) argv.push(...v);
    else if (v === true) argv.push(`--${k}`);
    else if (v === false || v === null) continue;
    else if (Array.isArray(v)) {
      for (const x of v) argv.push(`--${k}`, typeof x === "object" ? JSON.stringify(x) : String(x));
    } else argv.push(`--${k}`, typeof v === "object" ? JSON.stringify(v) : String(v));
  }
  const hasKey = argv.some((t) => t === IDEMPOTENCY_KEY || t.startsWith(`${IDEMPOTENCY_KEY}=`));
  if (key !== undefined && key !== "" && !hasKey) argv.push(IDEMPOTENCY_KEY, key);
  return argv;
}

function checkArgv(argv: readonly string[]): void {
  // The subcommand is the first token: a leading option (`--harness t3 land-check`) would hide it
  // from this check and from the gate rules, so refuse it rather than skip past known options.
  if ((argv[0] ?? "").startsWith("-"))
    throw new Error(`operation must start with an orch.py command, not ${argv[0]}`);
  const forbidden = FORBIDDEN[argv[0] ?? ""] ?? [];
  for (const token of argv.slice(1)) {
    const name = token.startsWith("--")
      ? (token.slice(2).split("=", 1)[0] ?? "").toLowerCase()
      : "";
    if (name !== "" && forbidden.some((long) => long.startsWith(name)))
      throw new Error(
        `${argv[0]} in a pipe cannot pass ${token}; run it directly to queue or merge`,
      );
  }
}

/**
 * The argv for one step. A non-gate step always carries its idempotency key. A gate carries it only
 * when the Python layer revalidates the replay (a ref and no landing flag), so a reused key can
 * never replay a stale decision such as `scope` over a dirtied tree.
 */
export function buildArgv(
  operation: string,
  args: DagObject,
  key?: string,
  gate = false,
): string[] {
  const argv = toArgv(operation, args);
  checkArgv(argv);
  const replayable =
    !gate ||
    (REVALIDATED.has(argv[0] ?? "") && argv.some((t) => t === "--ref" || t.startsWith("--ref=")));
  return replayable && key !== undefined ? toArgv(operation, args, key) : argv;
}

export const RESERVED = new Set(["__proto__", "constructor", "prototype"]);

export function checkSafe(v: unknown, label: string): void {
  if (v === null || typeof v !== "object") return;
  if (Array.isArray(v)) return v.forEach((x) => checkSafe(x, label));
  for (const [k, x] of Object.entries(v)) {
    if (RESERVED.has(k)) throw new Error(`${label}: invalid key "${k}"`);
    checkSafe(x, label);
  }
}

export function canonical(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  const r = v as Record<string, unknown>;
  return `{${Object.keys(r)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonical(r[k])}`)
    .join(",")}}`;
}
