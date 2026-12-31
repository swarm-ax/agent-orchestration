import { isAscii } from "../commands-dispatch/pycompat.ts";
import { parseForgeItem, policyForgeRepo, policyKey } from "../commands/landing/forge-item.ts";
import { pyTruthy } from "../commands/landing/forge/py-value.ts";
import { legacyPrUrlKey } from "../commands/landing/forge/ref-key.ts";
import { pythonRegex } from "../parity/regex.ts";
import { cleanRef } from "../projection/clean-ref.ts";
import { handbackSnapshot } from "./handback-attribution.ts";
import type { ReportRequest } from "./handback-report.ts";
import { deferNow } from "./types.ts";

const digits = pythonRegex(String.raw`^[0-9]+\Z`);
const short = pythonRegex(String.raw`^PR[- #]+([1-9][0-9]*)\Z`, "i");
const qualified = pythonRegex(String.raw`^([A-Za-z0-9_.~-]+(?:/[A-Za-z0-9_.~-]+)+)#([0-9]+)\Z`);

function target(label: string, expected: string): string | undefined {
  if (!isAscii(label)) deferNow("non-ASCII receipt binding");
  const url = legacyPrUrlKey(label);
  if (url !== null) return url;
  const item = parseForgeItem(label);
  if (item !== undefined) {
    const [host = "", ...path] = item.repo.split("/");
    if ((host.includes(".") || host.includes(":") || path.length > 1) && digits.test(item.itemId))
      return policyKey(item);
  }
  const [host = "", ...path] = expected.split("/");
  const number = short.exec(label)?.[1];
  if (number !== undefined && path.length) {
    const prefix =
      path.length === 1 && !host.includes(".") && !host.includes(":") ? "github.com/" : "";
    return prefix + expected + "#" + number;
  }
  const match = qualified.exec(label);
  if (!match) return undefined;
  return (
    policyForgeRepo((path.length >= 2 ? host : "github.com") + "/" + (match[1] ?? ""), "443") +
    "#" +
    (match[2] ?? "")
  );
}

export function receiptBinding(
  request: ReportRequest,
  expected: string,
  ledger: string,
  repo: string,
  ref: string,
): { expectedRepo: string; expectedPr?: string } {
  const direct = target(request.ref, expected);
  let latest, sameRun;
  if (direct === undefined) {
    const key = cleanRef(ref);
    for (const row of handbackSnapshot(ledger).rows) {
      if (row.repo !== repo || typeof row.ref !== "string" || cleanRef(row.ref) !== key) continue;
      if (row.event === "handback-receipt" && row.check !== "forge") continue;
      const recorded = pyTruthy(row.pr) ? row.pr : row.pr_url;
      if (typeof recorded !== "string") continue;
      const bound = target(recorded, expected);
      if (bound === undefined) continue;
      latest = bound;
      if (request.runId !== "" && row.run_id === request.runId) sameRun = bound;
    }
  }
  const binding = direct ?? sameRun ?? latest;
  if (binding === undefined) return { expectedRepo: expected };
  const split = binding.lastIndexOf("#");
  return { expectedRepo: binding.slice(0, split), expectedPr: binding.slice(split + 1) };
}
