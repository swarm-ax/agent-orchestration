import { pythonRegex } from "../parity/regex.ts";

const STATUSES = ["DONE", "BLOCKED", "INCOMPLETE", "ESCALATE"];
const RECEIPT_FIELDS = 7;

const lineBreak = pythonRegex(String.raw`\r\n|[\r\n\u2028\u2029]`);
const bom = pythonRegex(String.raw`^\uFEFF`);
const fencePattern = pythonRegex(String.raw`^ {0,3}(` + "`{3,}" + String.raw`|~{3,})(.*)\Z`);
const shaPattern = pythonRegex(String.raw`^(?:[a-f0-9]{40}|[a-f0-9]{64})\Z`);
const prPattern = pythonRegex(
  String.raw`^https?://([a-z0-9.-]+(?::[0-9]+)?/[a-z0-9_.~/-]+?)/(?:-/)?(?:pull|pulls|merge_requests|pull-requests|pullrequest)/([1-9][0-9]{0,18})/?\Z`,
  "i",
);
const statusLine = pythonRegex(
  String.raw`^STATUS: (DONE|BLOCKED|INCOMPLETE|ESCALATE)(?:[ \t]+[^\r\n]*)?(?:\r?\n|\Z)`,
);
const prLine = pythonRegex(
  String.raw`^PR (https?://\S{1,512}), head ([a-f0-9]{40}|[a-f0-9]{64})(?:,[^\r\n]*)?\r?$`,
  "m",
);
const commitLine = pythonRegex(String.raw`^head:?[ \t]+([a-f0-9]{40}|[a-f0-9]{64})\r?$`, "im");

type Verification = { command: string; exit_code: number };
export type Receipt = {
  STATUS: string;
  PR: string | null;
  HEAD: string | null;
  CHECKS: string;
  OBSTACLES: string[];
  VERIFICATION: Verification[];
  SUMMARY: string;
};

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isVerification(value: unknown): value is Verification {
  return (
    isObject(value) &&
    Object.keys(value).length === 2 &&
    typeof value.command === "string" &&
    value.command.trim().length > 0 &&
    typeof value.exit_code === "number" &&
    Number.isSafeInteger(value.exit_code)
  );
}

function validStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item: unknown) => typeof item === "string");
}

function validPr(value: unknown): value is string | null {
  return value === null || (typeof value === "string" && prPattern.test(value));
}

function validHead(value: unknown): value is string | null {
  return value === null || (typeof value === "string" && shaPattern.test(value));
}

function buildReceipt(value: Record<string, unknown>): Receipt | null {
  if (Object.keys(value).length !== RECEIPT_FIELDS) return null;
  if (typeof value.STATUS !== "string" || !STATUSES.includes(value.STATUS)) return null;
  if (!validPr(value.PR) || !validHead(value.HEAD)) return null;
  if (value.PR !== null && value.HEAD === null) return null;
  if (typeof value.CHECKS !== "string" || !validStringList(value.OBSTACLES)) return null;
  if (!Array.isArray(value.VERIFICATION) || !value.VERIFICATION.every(isVerification)) return null;
  if (typeof value.SUMMARY !== "string" || value.SUMMARY.split(lineBreak).length > 8) return null;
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

function parseReceipt(text: string): Receipt {
  const value: unknown = JSON.parse(text.replace(bom, ""));
  const receipt = isObject(value) ? buildReceipt(value) : null;
  if (receipt === null) throw new Error("invalid receipt fields");
  return receipt;
}

function collectStrings(root: unknown): string[] {
  const out: string[] = [];
  const pending: unknown[] = [root];
  while (pending.length > 0) {
    const value = pending.pop();
    if (typeof value === "string") out.push(value);
    else if (Array.isArray(value)) {
      for (let i = value.length - 1; i >= 0; i--) pending.push(value[i]);
    } else if (isObject(value)) pending.push(Object.values(value));
  }
  return out;
}

function collectBlocks(text: string, blocks: Set<string>): void {
  let fence = "";
  let content: string[] | null = null;
  for (const line of text.split(lineBreak)) {
    const [, mark = "", info = ""] = fencePattern.exec(line) ?? [];
    if (fence === "" && mark !== "") {
      fence = mark;
      if (info.trim() === "orch-receipt") content = [];
    } else if (fence !== "" && mark.startsWith(fence) && info.trim() === "") {
      if (content !== null) blocks.add(content.join("\n").trim());
      content = null;
      fence = "";
    } else if (content !== null) {
      content.push(line);
    }
  }
  if (content !== null) throw new Error("unclosed receipt block");
}

function parseReport(text: string): Receipt | null {
  let report: unknown = text;
  try {
    report = JSON.parse(text.replace(bom, ""));
  } catch {
    // Plain text reports share the same fenced format as adapter JSON string values.
  }
  const blocks = new Set<string>();
  for (const value of collectStrings(report)) collectBlocks(value, blocks);
  if (blocks.size > 1) throw new Error("multiple receipt blocks");
  const first = blocks.values().next();
  return first.done === true ? null : parseReceipt(first.value);
}

/** Match `receipt-digest.ts`'s `recover`: fenced `orch-receipt` block or terminal status line. */
export function recoverReceipt(text: string): Receipt | null {
  const receipt = parseReport(text);
  if (receipt !== null) return receipt;
  const status = statusLine.exec(text.trimStart());
  if (!status || status[1] === undefined) return null;
  const delivery = prLine.exec(text);
  const commit = commitLine.exec(text);
  const head = delivery?.[2] ?? commit?.[1]?.toLowerCase() ?? null;
  return buildReceipt({
    STATUS: status[1],
    PR: delivery?.[1] ?? null,
    HEAD: head,
    CHECKS: "",
    OBSTACLES: [],
    VERIFICATION: [],
    SUMMARY: "",
  });
}

function escapeAscii(text: string): string {
  let out = '"';
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 0x22) out += '\\"';
    else if (code === 0x5c) out += "\\\\";
    else if (code === 0x08) out += "\\b";
    else if (code === 0x0c) out += "\\f";
    else if (code === 0x0a) out += "\\n";
    else if (code === 0x0d) out += "\\r";
    else if (code === 0x09) out += "\\t";
    else if (code < 0x20 || code >= 0x7f) out += `\\u${code.toString(16).padStart(4, "0")}`;
    else out += text.charAt(i);
  }
  return out + '"';
}

function formatJsonValue(value: string | number | null | readonly string[]): string {
  if (value === null) return "null";
  if (typeof value === "number") return Object.is(value, -0) ? "0" : String(value);
  if (typeof value === "string") return escapeAscii(value);
  return `[${value.map((item) => escapeAscii(item)).join(", ")}]`;
}

/** Exact match for Python `json.dumps(receipt, ensure_ascii=True)`. */
export function dumpsReceiptAscii(receipt: Receipt): string {
  const steps = receipt.VERIFICATION.map(
    (step) =>
      `{"command": ${escapeAscii(step.command)}, "exit_code": ${formatJsonValue(step.exit_code)}}`,
  ).join(", ");
  return (
    `{"STATUS": ${escapeAscii(receipt.STATUS)}, ` +
    `"PR": ${formatJsonValue(receipt.PR)}, ` +
    `"HEAD": ${formatJsonValue(receipt.HEAD)}, ` +
    `"CHECKS": ${escapeAscii(receipt.CHECKS)}, ` +
    `"OBSTACLES": ${formatJsonValue(receipt.OBSTACLES)}, ` +
    `"VERIFICATION": [${steps}], ` +
    `"SUMMARY": ${escapeAscii(receipt.SUMMARY)}}`
  );
}
