import type { DagObject, DagSpec, DagStep, DagValue } from "./dag.ts";

export type BatchDispatchParams = DagObject & {
  readonly items: readonly DagObject[];
  readonly maxIterations?: number;
};

// Each template step is one real `orch.py` primitive. Params use that primitive's own flag names
// (`repo-dir`, `expect-pr`) and are routed to every step whose list names them.
// Unknown or malformed params are rejected so a typo never silently drops a gate input.
const FLAGS = {
  handback: [
    "ref",
    "report",
    "expect-pr",
    "repo-dir",
    "assets",
    "catalog",
    "ledger",
    "now",
    "run-id",
    "effective",
    "candidates",
    "receipt",
  ],
  scope: ["base", "head", "expect", "repo-dir", "max-files", "max-lines", "assets", "catalog"],
  select: [
    "ref",
    "implementer",
    "available",
    "complexity",
    "risk",
    "paths",
    "assets",
    "catalog",
    "repo-dir",
    "now",
  ],
  "review-round": [
    "ref",
    "repo-dir",
    "repo-name",
    "run-id",
    "forge-state",
    "result",
    "finding-class",
    "from-report",
    "base",
    "head",
    "delta-from",
    "evidence",
    "reviewer",
    "implementer",
    "report",
    "resolves",
    "dirty",
    "assets",
    "catalog",
    "now",
  ],
  // `operation`, `receipt`, `status` and `merge-method` are left out: a pipe decides, it never lands.
  "land-check": [
    "ref",
    "risk",
    "repo-name",
    "available",
    "repo-dir",
    "base",
    "head",
    "attestation",
    "adapter",
    "forge-state",
    "target",
    "write-receipt",
    "assets",
    "catalog",
    "now",
  ],
  launch: [
    "available",
    "harness",
    "assets",
    "catalog",
    "now",
    "out",
    "plans-dir",
    "no-probe",
    "paths",
    "exclude-provider",
    "print-brief",
  ],
} satisfies Record<string, readonly string[]>;
type Operation = keyof typeof FLAGS;

const REQUIRED: Record<string, readonly string[]> = {
  "@post-impl": ["ref", "report", "base", "implementer", "available", "complexity", "risk"],
  "@post-review": ["ref", "risk", "result"],
};
// `argparse` nargs="+" flags: a repeated flag keeps only its last value, so pass one flag, many values.
const LISTS = new Set(["expect", "paths"]);
const REPEATED = new Set(["finding-class", "evidence", "resolves", "exclude-provider"]);
const SWITCHES = new Set(["expect-pr", "dirty", "no-probe", "print-brief"]);
const INTEGERS = new Set(["max-files", "max-lines"]);
const MAX_ITEMS = 64;
const ACTION_OK = "action: ok";
const ACTION_REVIEWED = "action: review complete";
// What `handback` prints when the report is ready for the next gate: a header-less report with
// delivery evidence, `STATUS: DONE` with delivery evidence or a result, or a verified
// `orch-receipt` (`review the result (head matches ...)` or `(receipt declares no commit ...)`).
const ACTIONS_READY = [
  "action: verify delivery for ",
  "action: review the delivery evidence for ",
  "action: review the result for ",
  "action: review the result (",
];

const noControl = (value: string): boolean =>
  Array.from(value).every((char) => char.charCodeAt(0) > 31 && char !== "\u007f");
// Text that argparse can take as a value: no leading `-` (it would parse as another flag).
const text = (value: unknown): value is string =>
  typeof value === "string" && value.trim() !== "" && !value.startsWith("-") && noControl(value);
const texts = (value: unknown): boolean =>
  Array.isArray(value) && value.length > 0 && value.every(text);
function valid(flag: string, value: unknown): boolean {
  if (LISTS.has(flag)) return texts(value);
  if (REPEATED.has(flag)) return text(value) || texts(value);
  if (SWITCHES.has(flag)) return typeof value === "boolean";
  if (INTEGERS.has(flag))
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
  return text(value);
}

function checkParams(label: string, params: DagObject, operations: readonly Operation[]): void {
  const known = new Set<string>(operations.flatMap((op) => FLAGS[op]));
  const unknown = Object.keys(params).filter((flag) => !known.has(flag));
  if (unknown.length > 0)
    throw new Error(
      `${label}: unknown params ${unknown.join(", ")}; allowed: ${[...known].join(", ")}`,
    );
  const invalid = Object.entries(params).filter(([flag, value]) => !valid(flag, value));
  if (invalid.length > 0)
    throw new Error(
      `${label}: invalid values for ${invalid.map(([flag]) => flag).join(", ")}; use non-empty text without control characters or a leading "-" (switches take true or false, integers take a non-negative number)`,
    );
  const missing = (REQUIRED[label] ?? []).filter((flag) => !(flag in params));
  if (missing.length > 0) throw new Error(`${label} requires params: ${missing.join(", ")}`);
}

function stepArgs(op: Operation, params: DagObject, lead: readonly string[] = []): DagObject {
  const args: Record<string, DagValue> = {};
  const argv = [...lead];
  for (const flag of FLAGS[op]) {
    const value = params[flag];
    if (value === undefined) continue;
    if (LISTS.has(flag)) argv.push(`--${flag}`, ...(value as readonly string[]));
    else args[flag] = value;
  }
  return argv.length > 0 ? { argv, ...args } : args;
}

export function postImplTemplate(params: DagObject): DagSpec {
  checkParams("@post-impl", params, ["handback", "scope", "select"]);
  return {
    steps: [
      {
        id: "handback",
        operation: "handback",
        args: stepArgs("handback", params),
        outputs: ["action"],
      },
      {
        id: "scope",
        operation: "scope",
        args: stepArgs("scope", params),
        when: { op: "startsWith", value: "$handback.action", operand: ACTIONS_READY },
        gate: true,
        outputs: ["action"],
      },
      {
        id: "select",
        operation: "select",
        args: { ...stepArgs("select", params), role: "reviewer" },
        when: { op: "equals", value: "$scope.action", operand: ACTION_OK },
        gate: true,
      },
    ],
  };
}

export function batchDispatchTemplate(params: BatchDispatchParams): DagSpec {
  const { items, maxIterations = 16, ...shared } = params;
  const ceiling = Math.min(maxIterations, MAX_ITEMS);
  if (typeof maxIterations !== "number" || !Number.isInteger(maxIterations) || maxIterations < 1)
    throw new Error("@batch-dispatch maxIterations must be a positive integer");
  if (!Array.isArray(items) || items.length === 0 || items.length > ceiling)
    throw new Error(`@batch-dispatch requires 1 to ${ceiling} items`);
  checkParams("@batch-dispatch", shared, ["launch"]);
  const steps: DagStep[] = items.map((item: DagValue, i) => {
    const entry = item !== null && typeof item === "object" && !Array.isArray(item) ? item : {};
    const { spec, ...flags } = entry as DagObject;
    if (!text(spec)) throw new Error(`@batch-dispatch item ${i} requires a spec path`);
    checkParams(`@batch-dispatch item ${i}`, flags, ["launch"]);
    return {
      id: `dispatch-${i}`,
      operation: "launch",
      args: stepArgs("launch", { ...shared, ...flags }, [spec]),
    };
  });
  return { maxIterations: ceiling, steps };
}

export function postReviewTemplate(params: DagObject): DagSpec {
  checkParams("@post-review", params, ["review-round", "land-check"]);
  return {
    steps: [
      {
        id: "review",
        operation: "review-round",
        args: stepArgs("review-round", params),
        outputs: ["action"],
      },
      {
        id: "land",
        operation: "land-check",
        args: stepArgs("land-check", params),
        when: { op: "equals", value: "$review.action", operand: ACTION_REVIEWED },
        gate: true,
      },
    ],
  };
}

export function resolveTemplate(name: string, params: DagObject | BatchDispatchParams): DagSpec {
  switch (name) {
    case "@post-impl":
      return postImplTemplate(params);
    case "@batch-dispatch":
      return batchDispatchTemplate(params as BatchDispatchParams);
    case "@post-review":
      return postReviewTemplate(params);
    default:
      throw new Error(`Unknown pipe template: ${name}`);
  }
}
