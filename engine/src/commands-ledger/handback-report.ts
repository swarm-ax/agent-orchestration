/**
 * `orch.py handback --report` for the reports that record nothing: a leading `DONE` or `ESCALATE`
 * status and no receipt. Every other report logs rows or runs the receipt engine, so it defers.
 */
import { resolve } from "node:path";

import { landingRemoteRepo } from "../commands/landing/forge/remotes.ts";
import { readBounded, textOf } from "../commands/ops/files.ts";
import { isAbsent } from "../commands/shared/sandbox.ts";
import { splitLines, strip } from "../core/yaml.ts";
import { pythonRegex } from "../parity/regex.ts";
import { checkoutRoot, gitAnswer } from "./checkout.ts";
import { deferNow, handled, type LedgerCommandResult, type LedgerEnv } from "./types.ts";

/** Python accepts 16 MiB; a longer report is its to read. */
const REPORT_BYTES = 256 * 1024;
const STATUS = pythonRegex(String.raw`^STATUS: (DONE|BLOCKED|INCOMPLETE|ESCALATE)(?:\s+.*)?\Z`);
const PR = String.raw`(?P<url>https?://(?P<repo>[^\s<>/?#]{1,255}/[^\s<>:?#]{1,1024}?)/(?:-/)?(?:pull|pulls|merge_requests|pull-requests|pullrequest)/[1-9][0-9]{0,18}(?![\w-]))`;
const HEAD = String.raw`(?<![\w-])head(?:[ \t]+|:[ \t]*)`;
const SHA = String.raw`[0-9a-f]{7,40}(?![0-9a-f-])`;
const delivery = pythonRegex(
  String.raw`${PR}(?:,[ \t]*${HEAD}(?P<pr_head>${SHA}))?|${HEAD}(?P<head>${SHA})`,
  "i",
);
const finalLine = pythonRegex(String.raw`^PR ${PR}, head ${SHA}(?:,.*)?\Z`, "i");
const ascii = pythonRegex(String.raw`^[\x20-\x7e]*\Z`);
const runId = pythonRegex(String.raw`^[A-Za-z0-9._-]{1,64}\Z`);

export type ReportRequest = {
  ref: string;
  report: string;
  expectPr: boolean;
  designBlock: boolean;
  runId: string;
  receipt: string;
  /** `orch.py handback ...` as the corrective command spells it, without `--design-block`. */
  rerun: () => string;
};

function readReport(env: LedgerEnv, path: string): string {
  if (path === "-" || path.startsWith("~")) deferNow("report from stdin or home");
  const text = textOf(readBounded(resolve(env.cwd, path), REPORT_BYTES), REPORT_BYTES);
  if (text === undefined) return deferNow("report present but not a small UTF-8 file");
  const body = text.startsWith("\uFEFF") ? text.slice(1) : text;
  return body.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
}

type Match = { url: string | undefined; repo: string; sha: string | undefined };
type Delivery = { matches: Match[]; finals: [string, string][] };

function scan(text: string): Delivery {
  const found: Delivery = { matches: [], finals: [] };
  for (const line of splitLines(text)) {
    const final = finalLine.exec(strip(line));
    if (final !== null) found.finals.push([final[2] ?? "", final[0]]);
    // `finditer`: `split` returns each match's four groups between the unmatched pieces.
    const parts = line.split(delivery);
    for (let at = 1; at < parts.length; at += 5) {
      const [url, repo, prHead, head] = parts.slice(at, at + 4);
      found.matches.push({ url, repo: repo ?? "", sha: (prHead ?? head)?.toLowerCase() });
    }
  }
  return found;
}

/** `_expected_repo` for a report that names pull requests: the checkout's own remote, else none. */
function expectedRepo(env: LedgerEnv, request: ReportRequest): string {
  if (request.ref.includes("#") || request.ref.includes(":")) deferNow("ref may name a forge item");
  const root = checkoutRoot(env) ?? env.cwd;
  for (const remote of ["upstream", "origin"]) {
    const url = gitAnswer(env, root, ["remote", "get-url", "--", remote]);
    const identity = url === undefined ? null : landingRemoteRepo(url);
    if (identity !== null) return identity.toLowerCase();
  }
  // Python would now derive the repository name from the checkout to filter the URLs.
  if (request.expectPr) deferNow("pull request filtering needs the checkout name");
  return "";
}

function matches(urlRepo: string, expected: string): boolean {
  const name = urlRepo.toLowerCase();
  if (!ascii.test(urlRepo)) deferNow("non-ASCII repository URL");
  return expected === "" || name === expected || name.slice(name.indexOf("/") + 1) === expected;
}

const list = (values: readonly string[]): string =>
  `[${[...new Set(values)].map((value) => JSON.stringify(value)).join(", ")}]`;

/** Refuses a `--receipt` sidecar that does not exist; a present one is recorded by Python. */
function refuseSidecar(env: LedgerEnv, sidecar: string): LedgerCommandResult {
  if (sidecar.startsWith("~") || !isAbsent(resolve(env.cwd, sidecar)))
    deferNow("receipt intake records a ledger row");
  return handled(1, ["action: supply a readable JSON file with --receipt and rerun handback"]);
}

type Delivered = { urls: string[]; shas: string[]; final: string | undefined };

/** `_delivery` over the URLs of the expected repository; only printable ASCII is decided here. */
function delivered(env: LedgerEnv, request: ReportRequest, text: string): Delivered {
  const found = scan(text);
  const named = found.finals.length > 0 || found.matches.some((match) => match.url !== undefined);
  const expected = named ? expectedRepo(env, request) : "";
  // A URL of another repository drops its whole match, the head that follows it included.
  const kept = found.matches.filter(
    (match) => match.url === undefined || matches(match.repo, expected),
  );
  const urls = kept.flatMap((match) => (match.url === undefined ? [] : [match.url]));
  const shas = kept.flatMap((match) => (match.sha === undefined ? [] : [match.sha]));
  const final = found.finals.findLast(([repo]) => matches(repo, expected))?.[1];
  if (![...urls, final ?? ""].every((value) => ascii.test(value))) deferNow("non-ASCII delivery");
  return { urls, shas, final };
}

/** `_delivery_action` for the two statuses decided here, plus the refused `--design-block`. */
function nextAction(request: ReportRequest, status: string, detected: boolean, line: number) {
  const { ref, report } = request;
  if (request.designBlock)
    return `remove --design-block for the ${status} report and run ${request.rerun()}`;
  if (status === "incomplete") return `ask the child for its delivery for ${ref}`;
  if (status === "unknown")
    return `use the implementer's escalation assessment at '${report}':${line} (references/escalation.md)`;
  return `review the ${detected ? "delivery evidence" : "result"} for ${ref}`;
}

export function handbackReport(env: LedgerEnv, request: ReportRequest): LedgerCommandResult {
  const text = readReport(env, request.report);
  if (request.runId !== "" && !runId.test(request.runId)) deferNow("run id needs Python");
  if (request.receipt !== "") return refuseSidecar(env, request.receipt);
  if (text.includes("orch-receipt")) deferNow("receipt intake records a ledger row");
  const lines = splitLines(text).map(strip);
  const first = lines.findIndex((line) => line !== "");
  const declared = STATUS.exec(lines[first] ?? "")?.[1]?.toLowerCase() ?? "";
  if (declared !== "done" && declared !== "escalate")
    deferNow("report present without a DONE or ESCALATE status line");
  const { urls, shas, final } = delivered(env, request, text);
  const detected = urls.length > 0 || shas.length > 0;
  let status = declared;
  if (declared === "escalate") status = "unknown";
  else if (request.expectPr && !detected) status = "incomplete";
  return handled(request.designBlock ? 1 : 0, [
    "receipt action: ask the child for its orch-receipt block and rerun handback with the report",
    `handback: ${status} | declared status: ${declared} | pull requests: ${list(urls)} | ` +
      `head SHAs: ${list(shas)} | final PR line: ${final === undefined ? "null" : JSON.stringify(final)} | ` +
      "delivery verified: no",
    `action: ${nextAction(request, status, detected, first + 1)}`,
  ]);
}
