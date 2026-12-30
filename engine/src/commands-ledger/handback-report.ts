/**
 * `orch.py handback --report` for the reports that record nothing: a leading `DONE` or `ESCALATE`
 * status and no receipt, plus local receipt intake.
 */
import { resolve } from "node:path";

import { landingRemoteRepo } from "../commands/landing/forge/remotes.ts";
import { readBounded, textOf } from "../commands/ops/files.ts";
import { runKey } from "../commands/shared/run-id.ts";
import { isAbsent } from "../commands/shared/sandbox.ts";
import { splitLines, strip } from "../core/yaml.ts";
import { pythonRegex } from "../parity/regex.ts";
import { checkoutRoot, expandUser, gitAnswer } from "./checkout.ts";
import { handbackIntake, pyRepr } from "./handback-intake.ts";
import {
  defer as deferFeature,
  rejectInput,
  handled,
  type LedgerCommandResult,
  type LedgerEnv,
} from "./report-refusal.ts";

export { pyRepr };

const REPORT_BYTES = 16 * 1024 * 1024;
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
const RUN_ID_EXPECTED =
  "a turn ID of 1\u2013200 characters matching [A-Za-z0-9._:/-]+ after up to four percent decodes (%XX)";
const EFFECTIVE_EXPECTED = "provider:model@effort with a recognized effort";

export type ReportRequest = {
  ref: string;
  report: string;
  expectPr: boolean;
  designBlock: boolean;
  runId: string;
  effective?: string;
  invalidEffective?: boolean;
  repo?: string;
  receipt: string;
  hasIntakeFlags?: boolean;
  /** `orch.py handback ...` as the corrective command spells it, without `--design-block`. */
  rerun: () => string;
  /** Checkout `Repo-name` / `origin` fallback when remotes do not match. */
  fallbackRepo: (root: string) => string;
};

function readReport(env: LedgerEnv, path: string): string {
  const expanded = expandUser(path, env.env?.HOME);
  if (expanded === undefined)
    rejectInput("cannot expand the report path", "pass an absolute path to --report");
  const text = textOf(readBounded(resolve(env.cwd, expanded), REPORT_BYTES), REPORT_BYTES);
  if (text === undefined)
    rejectInput(
      "report is unreadable, too large, or not valid UTF-8",
      "pass a readable UTF-8 report of at most 16 MiB with --report",
    );
  return text.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
}

const stripBom = (text: string): string => (text.startsWith("\uFEFF") ? text.slice(1) : text);

/** Adapter reports can carry text in nested JSON values. Keys are never delivery evidence. */
function reportTexts(raw: string): string[] {
  const text = stripBom(raw);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [text];
  }
  const texts: string[] = [];
  const pending = [parsed];
  while (pending.length > 0) {
    const value = pending.pop();
    if (typeof value === "string") texts.push(value);
    else if (typeof value === "object" && value !== null) {
      const nested = Object.values(value);
      for (let i = nested.length - 1; i >= 0; i--) pending.push(nested[i]);
    }
  }
  return texts;
}

function declaredStatus(texts: string[]): { declared: string; line: number } {
  for (const text of texts) {
    const lines = splitLines(stripBom(text)).map(strip);
    const first = lines.findIndex((line) => line !== "");
    const declared = STATUS.exec(lines[first] ?? "")?.[1]?.toLowerCase();
    if (declared !== undefined) return { declared, line: first + 1 };
  }
  return { declared: "", line: 1 };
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

/** `_expected_repo` for a report that names pull requests: the checkout's own remote, else policy/repo. */
function expectedRepo(env: LedgerEnv, request: ReportRequest): string {
  if (request.ref.includes("#") || request.ref.includes(":"))
    deferFeature("ref may name a forge item");
  const root = checkoutRoot(env) ?? env.cwd;
  for (const remote of ["upstream", "origin"]) {
    const url = gitAnswer(env, root, ["remote", "get-url", "--", remote]);
    const identity = url === undefined ? null : landingRemoteRepo(url);
    if (identity !== null) return identity.toLowerCase();
  }
  if (request.expectPr) return request.fallbackRepo(root);
  return "";
}

function matches(urlRepo: string, expected: string): boolean {
  const name = urlRepo.toLowerCase();
  if (!ascii.test(urlRepo)) deferFeature("non-ASCII repository URL");
  if (expected === "") return true;
  if (!expected.includes("/")) return name.slice(name.lastIndexOf("/") + 1) === expected;
  return name === expected || name.slice(name.indexOf("/") + 1) === expected;
}

const list = (values: readonly string[]): string =>
  `[${[...new Set(values)].map((value) => JSON.stringify(value)).join(", ")}]`;

type Delivered = { urls: string[]; shas: string[]; final: string | undefined };

/** `_delivery` over the URLs of the expected repository; only printable ASCII is decided here. */
function delivered(env: LedgerEnv, request: ReportRequest, found: Delivery): Delivered {
  const named = found.finals.length > 0 || found.matches.some((match) => match.url !== undefined);
  if ((named || request.expectPr) && (request.repo ?? "") !== "")
    deferFeature("explicit --repo changes expected repository");
  const expected = named ? expectedRepo(env, request) : "";
  // A URL of another repository drops its whole match, the head that follows it included.
  const kept = found.matches.filter(
    (match) => match.url === undefined || matches(match.repo, expected),
  );
  const urls = kept.flatMap((match) => (match.url === undefined ? [] : [match.url]));
  const shas = kept.flatMap((match) => (match.sha === undefined ? [] : [match.sha]));
  const final = found.finals.findLast(([repo]) => matches(repo, expected))?.[1];
  if (![...urls, final ?? ""].every((value) => ascii.test(value)))
    deferFeature("non-ASCII delivery");
  return { urls, shas, final };
}

/** `_delivery_action` for non-logging statuses, plus the refused `--design-block`. */
function nextAction(
  request: ReportRequest,
  status: string,
  declared: string,
  prCount: number,
  detected: boolean,
  line: number,
): string {
  const { ref, report } = request;
  if (request.designBlock)
    return `remove --design-block for the ${status} report and run ${request.rerun()}`;
  if (status === "delivery detected") {
    const evidence = prCount
      ? `the ${prCount} detected pull request${prCount === 1 ? "" : "s"}`
      : "the detected head evidence";
    return `verify delivery for ${ref} using ${evidence}`;
  }
  if (declared === "done" && status === "incomplete")
    return `ask the child for its delivery for ${ref}`;
  if (status === "unknown") {
    if (declared === "escalate")
      return `use the implementer's escalation assessment at ${pyRepr(report)}:${line} (references/escalation.md)`;
    return `ask the implementer for a leading DONE, BLOCKED or INCOMPLETE status for ${ref}, then rerun ${request.rerun()}`;
  }
  return `review the ${detected ? "delivery evidence" : "result"} for ${ref}`;
}

function classifyStatus(declared: string, detected: boolean, expectPr: boolean): string {
  if (declared === "escalate") return "unknown";
  if (declared === "done") return expectPr && !detected ? "incomplete" : "done";
  if (detected) return "delivery detected";
  return expectPr
    ? deferFeature("report present without a DONE or ESCALATE status line")
    : "unknown";
}

function maybeIntake(
  env: LedgerEnv,
  request: ReportRequest,
  texts: string[],
  found: Delivery,
  declared: string,
  firstLine: number,
): LedgerCommandResult | undefined {
  if (request.receipt === "" && !texts.some((text) => text.includes("orch-receipt")))
    return undefined;
  if (request.hasIntakeFlags === true) deferFeature("receipt intake flags need Python");
  if (
    request.receipt !== "" &&
    !request.receipt.startsWith("~") &&
    isAbsent(resolve(env.cwd, request.receipt))
  )
    return handled(1, ["action: supply a readable JSON file with --receipt and rerun handback"]);
  if (env.skillVersion === undefined)
    deferFeature("receipt intake needs environment and skill version");
  const named = found.finals.length > 0 || found.matches.some((match) => match.url !== undefined);
  return handbackIntake(env, request, declared, firstLine, named ? expectedRepo(env, request) : "");
}

export function handbackReport(env: LedgerEnv, request: ReportRequest): LedgerCommandResult {
  const texts = reportTexts(readReport(env, request.report));
  const { declared, line } = declaredStatus(texts);
  const found = scan(texts.join("\n"));
  const intake = maybeIntake(env, request, texts, found, declared, line);
  if (intake !== undefined) return intake;
  if (declared === "blocked" || declared === "incomplete")
    deferFeature("report present without a DONE or ESCALATE status line");
  const { urls, shas, final } = delivered(env, request, found);
  const detected = urls.length > 0 || shas.length > 0;
  const status = classifyStatus(declared, detected, request.expectPr);
  const header = [
    "receipt action: ask the child for its orch-receipt block and rerun handback with the report",
    `handback: ${status} | declared status: ${declared || "missing"} | pull requests: ${list(urls)} | ` +
      `head SHAs: ${list(shas)} | final PR line: ${final === undefined ? "null" : JSON.stringify(final)} | ` +
      "delivery verified: no",
  ];
  const errors: string[] = [];
  if (!request.designBlock) {
    if (request.runId !== "" && runKey(request.runId) === undefined)
      errors.push(`error: invalid --run-id ${pyRepr(request.runId)}; expected ${RUN_ID_EXPECTED}`);
    const effective = request.effective ?? "";
    if (request.invalidEffective === true)
      errors.push(
        `error: invalid --effective ${pyRepr(effective)}; expected ${EFFECTIVE_EXPECTED}`,
      );
  }
  if (errors.length > 0)
    return handled(1, [
      ...header,
      ...errors,
      `action: replace the invalid values and rerun ${request.rerun()}`,
    ]);
  const action = nextAction(request, status, declared, new Set(urls).size, detected, line);
  return handled(request.designBlock ? 1 : 0, [...header, `action: ${action}`]);
}
