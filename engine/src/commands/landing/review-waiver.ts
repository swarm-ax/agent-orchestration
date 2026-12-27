// B7a P6a: required-verification waiver validation (`orch_review_verification.py`).
import { pythonRegex } from "../../parity/regex.ts";
import { cleanRef } from "../../projection/clean-ref.ts";
import { isMap, type Row } from "../review/projection.ts";
import { isCommitSha } from "../review/refs.ts";
import { Defer, isAscii } from "../review/report-text.ts";
import { validUnexecuted } from "../review/report.ts";
import { pyEquals } from "../review/values.ts";
import { parseForgeItem } from "./forge-item.ts";
import { validRepoName } from "./identity.ts";

const WAIVER_KEYS = ["repo", "ref", "base", "head", "approval"] as const;
const PATH = String.raw`[A-Za-z0-9_.~-]+(?:/[A-Za-z0-9_.~-]+)*`;
const QUALIFIED_REF = pythonRegex(
  String.raw`\A[A-Za-z0-9_.~-]+/${PATH}#[A-Za-z0-9][A-Za-z0-9_.:-]*\Z`,
);
const LEGACY_PR_URL = pythonRegex(
  String.raw`\Ahttps?://[a-z0-9][a-z0-9.-]*(?::[0-9]+)?/${PATH}/pull/[1-9][0-9]*(?:/(?:files|commits|checks|conversation|changes))?/?(?:[?#]\S*)?\Z`,
  "i",
);
const REPORT_URL = pythonRegex(String.raw`\A[a-z][a-z0-9+.-]*://\S+\Z`);
function toPlain(value: unknown): unknown {
  if (value instanceof Map) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Array.from(value)) {
      if (typeof k !== "string" || k === "__proto__") throw new Defer("non-plain waiver key");
      out[k] = toPlain(v);
    }
    return out;
  }
  return Array.isArray(value) ? value.map(toPlain) : value;
}
function validPolicyRef(ref: string): boolean {
  if (!isAscii(ref)) throw new Defer("non-ASCII waiver ref");
  return (
    ref === cleanRef(ref) ||
    QUALIFIED_REF.test(ref) ||
    LEGACY_PR_URL.test(ref) ||
    parseForgeItem(ref) !== undefined
  );
}
/** `valid_waiver` (orch_review_verification.py); accepts plain objects and `YamlMap`s. */
export function validWaiver(raw: unknown): boolean {
  const row = toPlain(raw);
  if (!isMap(row)) return false;
  const keys = Object.keys(row).filter((key) => key !== "verification");
  if (keys.length !== WAIVER_KEYS.length || !WAIVER_KEYS.every((k) => typeof row[k] === "string"))
    return false;
  if (Object.hasOwn(row, "verification")) {
    const valid = validUnexecuted(row.verification);
    if (valid === undefined) throw new Defer("UNEXECUTED waiver items need str.isprintable");
    if (!valid) return false;
  }
  const approval = row.approval as string;
  if (!isAscii(approval)) throw new Defer("non-ASCII waiver approval");
  return (
    validRepoName(row.repo as string) &&
    validPolicyRef(row.ref as string) &&
    isCommitSha(row.base as string) &&
    isCommitSha(row.head as string) &&
    REPORT_URL.test(approval)
  );
}
/** `applicable_approvals` (orch_review_verification.py); normalizes `YamlMap`s and uses value equality. */
export function applicableApprovals(approvals: unknown, inputs: Row): unknown {
  if (!Array.isArray(approvals)) return approvals;
  const box = toPlain(inputs.waived_verification);
  const waived = isMap(box) ? box.waiver : undefined;
  return approvals.filter((r) => {
    const item = toPlain(r);
    return (
      !isMap(item) ||
      !Object.hasOwn(item, "verification") ||
      (waived !== undefined && pyEquals(item, waived))
    );
  });
}
