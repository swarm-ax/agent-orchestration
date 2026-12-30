// B7a P6a: required-verification waiver validation (`orch_review_verification.py`).
import { isMap, type Row } from "../review/projection.ts";
import { pyEquals } from "../review/values.ts";
import { validWaiver as validPlainWaiver, yamlToPlain } from "./review-exceptions.ts";

export function validWaiver(raw: unknown): boolean {
  if (raw instanceof Map && Array.from(raw.keys()).some((key) => typeof key !== "string"))
    return false;
  return validPlainWaiver(yamlToPlain(raw));
}

export function applicableApprovals(approvals: unknown, inputs: Row): unknown {
  if (!Array.isArray(approvals)) return approvals;
  const box = yamlToPlain(inputs.waived_verification);
  const waived = isMap(box) ? box.waiver : undefined;
  return approvals.filter((r) => {
    const item = yamlToPlain(r);
    return (
      !isMap(item) ||
      !Object.hasOwn(item, "verification") ||
      (waived !== undefined && pyEquals(item, waived))
    );
  });
}
