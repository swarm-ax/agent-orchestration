import { Buffer } from "node:buffer";
import { readFileSync } from "node:fs";

import { pythonRegex } from "./parity/regex.ts";
import { readReport, storeReport, reportPointer, type Pointer } from "./receipt-archive.ts";
import { prPattern, shaPattern, verifyHead } from "./receipt-head.ts";

const statuses = ["DONE", "BLOCKED", "INCOMPLETE", "ESCALATE"];
const headChecks = [
  "invalid",
  "no-head",
  "wrong-repo",
  "wrong-pr",
  "closed-pr",
  "unavailable",
  "head-mismatch",
  "forge",
  "checkout",
];

const lineBreak = pythonRegex(String.raw`\r\n|[\r\n\u2028\u2029]`);
const bom = pythonRegex(String.raw`^\uFEFF`);
const fencePattern = pythonRegex(String.raw`^ {0,3}(` + "`{3,}" + String.raw`|~{3,})(.*)\Z`);

export const receiptFields = [
  "STATUS",
  "PR",
  "HEAD",
  "CHECKS",
  "OBSTACLES",
  "VERIFICATION",
  "SUMMARY",
];
export const receiptInstructions =
  'End with one fenced orch-receipt block containing the JSON object: STATUS (same as first line), PR (full URL or null), HEAD (full commit SHA or null), CHECKS (string), OBSTACLES (array of strings), VERIFICATION (array of {"command": string, "exit_code": integer}), SUMMARY (string, at most 8 lines). Use null HEAD only when there is no commit to verify. Keep secrets out of the receipt. In a shared checkout you may also save the same JSON to a file for the coordinator to pass with --receipt FILE.';

type Verification = { command: string; exit_code: number };
type Receipt = {
  STATUS: string;
  PR: string | null;
  HEAD: string | null;
  CHECKS: string;
  OBSTACLES: string[];
  VERIFICATION: Verification[];
  SUMMARY: string;
};

export type Intake = {
  mode: "intake";
  raw: string;
  sidecar?: string;
  directory: string;
  checkout: string;
  expectedRepo?: string;
  expectedPr?: string;
  declared?: string;
  expectPr: boolean;
  designBlock: boolean;
  budget?: unknown;
};
export type Query = {
  mode: "summary" | "errors";
  pointer: Pointer;
  directory: string;
  sidecar?: Pointer;
  check: string;
  observed?: string;
  budget?: unknown;
};

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function verification(value: unknown): value is Verification {
  return (
    isObject(value) &&
    Object.keys(value).length === 2 &&
    typeof value.command === "string" &&
    value.command.trim().length > 0 &&
    typeof value.exit_code === "number" &&
    Number.isSafeInteger(value.exit_code)
  );
}

export function parseReceipt(text: string): Receipt {
  const value: unknown = JSON.parse(text.replace(bom, ""));
  if (
    !isObject(value) ||
    Object.keys(value).length !== receiptFields.length ||
    typeof value.STATUS !== "string" ||
    !statuses.includes(value.STATUS) ||
    !(value.PR === null || (typeof value.PR === "string" && prPattern.test(value.PR))) ||
    !(value.HEAD === null || (typeof value.HEAD === "string" && shaPattern.test(value.HEAD))) ||
    (value.PR !== null && value.HEAD === null) ||
    typeof value.CHECKS !== "string" ||
    !Array.isArray(value.OBSTACLES) ||
    !value.OBSTACLES.every((item: unknown) => typeof item === "string") ||
    !Array.isArray(value.VERIFICATION) ||
    !value.VERIFICATION.every(verification) ||
    typeof value.SUMMARY !== "string" ||
    value.SUMMARY.split(lineBreak).length > 8
  ) {
    throw new Error("invalid receipt fields");
  }
  return {
    STATUS: value.STATUS,
    PR: value.PR,
    HEAD: value.HEAD,
    CHECKS: value.CHECKS,
    OBSTACLES: value.OBSTACLES,
    VERIFICATION: value.VERIFICATION.map(({ command, exit_code }) => ({ command, exit_code })),
    SUMMARY: value.SUMMARY,
  };
}

function* textValues(root: unknown): Generator<string> {
  const pending = [root];
  while (pending.length) {
    const value = pending.pop();
    if (typeof value === "string") yield value;
    else if (Array.isArray(value)) {
      for (let index = value.length - 1; index >= 0; index--) pending.push(value[index]);
    } else if (isObject(value)) pending.push(Object.values(value));
  }
}

function* reportBlocks(text: string): Generator<string> {
  let fence = "";
  let content: string[] | null = null;
  for (const line of text.split(lineBreak)) {
    const [, mark = "", info = ""] = fencePattern.exec(line) ?? [];
    if (!fence && mark) {
      fence = mark;
      if (info.trim() === "orch-receipt") content = [];
    } else if (fence && mark.startsWith(fence) && info.trim() === "") {
      if (content !== null) yield content.join("\n");
      content = null;
      fence = "";
    } else if (content !== null) {
      content.push(line);
    }
  }
  if (content !== null) throw new Error("unclosed receipt block");
}

export function parseReport(text: string, sidecar?: string): Receipt | null {
  let report: unknown = text;
  try {
    report = JSON.parse(text.replace(bom, ""));
  } catch {
    // Plain text reports share the same fenced format as adapter JSON string values.
  }
  const blocks = new Set<string>();
  for (const value of textValues(report)) {
    for (const block of reportBlocks(value)) blocks.add(block.trim());
  }
  if (blocks.size > 1) throw new Error("multiple receipt blocks");
  const [block] = blocks;
  const inline = block === undefined ? null : parseReceipt(block);
  if (sidecar === undefined) return inline;
  const saved = parseReceipt(sidecar);
  if (inline && JSON.stringify(inline) !== JSON.stringify(saved)) {
    throw new Error("receipt block differs from sidecar");
  }
  return saved;
}

type SummaryInput = {
  receipt: Receipt | null;
  check: string;
  pointer?: Pointer;
  sidecar?: Pointer | undefined;
  observed?: string | undefined;
};

function reportFields(r: Receipt | null, errorsOnly: boolean) {
  return {
    CHECKS: errorsOnly || !r || r.CHECKS === "" ? [] : [r.CHECKS],
    OBSTACLES: r?.OBSTACLES ?? [],
    VERIFICATION: r?.VERIFICATION.filter((step) => !errorsOnly || step.exit_code !== 0) ?? [],
    SUMMARY: errorsOnly || !r || r.SUMMARY === "" ? [] : r.SUMMARY.split(lineBreak),
  };
}

function appendField(
  output: Map<string, unknown>,
  key: string,
  values: unknown[],
  omitted: Map<string, number>,
  add: (key: string, value: unknown) => boolean,
): void {
  const kept: unknown[] = [];
  for (const value of values) {
    kept.push(value);
    const remaining = omitted.get(key) ?? 0;
    omitted.set(key, remaining - 1);
    if (!add(key, kept)) {
      kept.pop();
      omitted.set(key, remaining);
      if (kept.length) output.set(key, kept);
      break;
    }
  }
}

function receiptSummary(input: SummaryInput, budget: unknown, errorsOnly = false): string {
  const limit =
    typeof budget === "number" && Number.isSafeInteger(budget) && budget >= 256 && budget <= 65_536
      ? budget
      : 1280;
  const r = input.receipt;
  const fields = reportFields(r, errorsOnly);
  const omitted = new Map<string, number>(
    Object.entries(fields).map(([key, values]) => [key, values.length]),
  );
  if (r && r.PR !== null) omitted.set("PR", 1);
  if (input.pointer) omitted.set("pointer", 1);
  if (input.sidecar) omitted.set("sidecar", 1);
  const output = new Map<string, unknown>([
    ["check", input.check],
    ["omitted", undefined],
  ]);
  if (input.check === "invalid") output.set("error", "invalid receipt");
  // Keep the insertion order for byte-budget checks, including keys added and removed on a fit.
  const encoded = (): string => {
    output.set("omitted", Object.fromEntries(omitted));
    return JSON.stringify(Object.fromEntries(output));
  };
  const add = (key: string, value: unknown) => {
    output.set(key, value);
    if (Buffer.byteLength(encoded()) + 1 <= limit) return true;
    output.delete(key);
    return false;
  };
  if (input.observed !== undefined) add("observed", input.observed);
  if (r) {
    add("STATUS", r.STATUS);
    add("HEAD", r.HEAD);
    if (add("PR", r.PR)) omitted.delete("PR");
  }
  for (const key of ["pointer", "sidecar"] as const) {
    if (input[key] && add(key, input[key])) omitted.delete(key);
  }
  for (const [key, values] of Object.entries(fields))
    appendField(output, key, values, omitted, add);
  return encoded();
}

function decode(raw: string): string {
  return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(raw, "base64"));
}

export type IntakeResult = {
  check: string;
  pointer?: Pointer;
  sidecar?: Pointer | undefined;
  status?: string | undefined;
  pr?: string | null | undefined;
  head?: string | null | undefined;
  observed?: string | undefined;
  summary?: string;
};

export function prepareReceipt(
  request: Intake,
  env: Readonly<Record<string, string | undefined>>,
): {
  check: string;
  status: string | undefined;
  pr: string | null | undefined;
  preview: () => IntakeResult;
  save: () => IntakeResult;
} {
  const report = Buffer.from(request.raw, "base64");
  const sidecar =
    request.sidecar === undefined ? undefined : Buffer.from(request.sidecar, "base64");
  let receipt: Receipt | null = null;
  let check = "missing";
  let observed: string | undefined;
  try {
    receipt = parseReport(
      report.toString("utf8"),
      request.sidecar === undefined ? undefined : decode(request.sidecar),
    );
    if (receipt) {
      if (typeof request.declared === "string" && request.declared.toUpperCase() !== receipt.STATUS)
        throw new Error();
      if (request.designBlock && receipt.STATUS !== "BLOCKED") throw new Error();
      if (request.expectPr && receipt.STATUS === "DONE" && receipt.PR === null) throw new Error();
      ({ check, observed } = verifyHead(
        { HEAD: receipt.HEAD, PR: receipt.PR, STATUS: receipt.STATUS },
        {
          env,
          checkout: request.checkout,
          expectedRepo: request.expectedRepo,
          expectedPr: request.expectedPr,
        },
      ));
    }
  } catch {
    receipt = null;
    check = "invalid";
  }
  const preview = (): IntakeResult => {
    if (check === "missing") return { check };
    const pointer = reportPointer(request.directory, report);
    const saved = sidecar === undefined ? undefined : reportPointer(request.directory, sidecar);
    const input = { receipt, check, pointer, sidecar: saved, observed };
    return {
      check,
      pointer,
      sidecar: saved,
      status: receipt?.STATUS,
      pr: receipt?.PR,
      head: receipt?.HEAD,
      observed,
      summary: receiptSummary(input, request.budget),
    };
  };
  const result = preview();
  return {
    check,
    status: receipt?.STATUS,
    pr: receipt?.PR,
    preview: () => result,
    save: (): IntakeResult => {
      if (check !== "missing") {
        storeReport(request.directory, report);
        if (sidecar !== undefined) storeReport(request.directory, sidecar);
      }
      return result;
    },
  };
}

export function queryReceipt(request: Query): { summary: string } | { failure: true } {
  if (!headChecks.includes(request.check)) return { failure: true };
  const read = (pointer: Pointer) => readReport(request.directory, pointer).toString("utf8");
  const text = read(request.pointer);
  const sidecar = request.sidecar ? read(request.sidecar) : undefined;
  const receipt = request.check === "invalid" ? null : parseReport(text, sidecar);
  return {
    summary: receiptSummary({ ...request, receipt }, request.budget, request.mode === "errors"),
  };
}

export async function receiptStream(input?: string): Promise<object> {
  try {
    const request = JSON.parse(input ?? readFileSync(0, "utf8")) as
      | Intake
      | Query
      | Parameters<typeof import("./receipt-digest.ts").digest>[0];
    if (request.mode === "digest") {
      const { digest } = await import("./receipt-digest.ts");
      return await digest(request);
    }
    return request.mode === "intake"
      ? prepareReceipt(request, process.env).save()
      : queryReceipt(request);
  } catch {
    return { failure: true };
  }
}
