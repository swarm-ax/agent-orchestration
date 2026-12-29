import { redact } from "./git-ops.ts";
import type { CheckRunSnapshot } from "./rest-reads.ts";

export const DEFAULT_REQUIRED_PR_CHECKS = [
  "validate",
  "typescript",
  "Native engine (ubuntu-22.04)",
] as const;

type FailedCheck = { name: string; conclusion: string; htmlUrl: string | null };
type PendingCheck = { name: string; state: string };
type Verdict = {
  status: "passed" | "pending" | "failed";
  passed: string[];
  pending: PendingCheck[];
  failed: FailedCheck[];
};

const finishedAt = ({ status, completedAt }: CheckRunSnapshot) =>
  status !== "completed" || completedAt === null ? Infinity : Date.parse(completedAt);
const supersedes = (next: CheckRunSnapshot, held: CheckRunSnapshot) =>
  next.id > held.id || (next.id === held.id && finishedAt(next) > finishedAt(held));

export function latestCheckRuns(runs: readonly CheckRunSnapshot[]): Map<string, CheckRunSnapshot> {
  const latest = new Map<string, CheckRunSnapshot>();
  for (const run of runs) {
    const held = latest.get(run.name);
    if (held === undefined || supersedes(run, held)) latest.set(run.name, run);
  }
  return latest;
}

export function evaluatePrChecks(
  runs: readonly CheckRunSnapshot[],
  requiredChecks: readonly string[] = DEFAULT_REQUIRED_PR_CHECKS,
): Verdict {
  const latest = latestCheckRuns(runs);
  const passed: string[] = [];
  const pending: PendingCheck[] = [];
  const failed: FailedCheck[] = [];
  for (const name of requiredChecks) {
    const run = latest.get(name);
    if (run === undefined) pending.push({ name, state: "missing" });
    else if (run.status !== "completed") pending.push({ name, state: run.status });
    else if (run.conclusion === "success") passed.push(name);
    else failed.push({ name, conclusion: run.conclusion ?? "unknown", htmlUrl: run.htmlUrl });
  }
  const unfinished = pending.length > 0 ? "pending" : "passed";
  return { status: failed.length > 0 ? "failed" : unfinished, passed, pending, failed };
}

const ESCAPES =
  // oxlint-disable-next-line no-control-regex -- terminal escapes are matched by their control bytes
  /(?:\u001B\]|\u009D)[^\u0007\u001B\u009C]*(?:\u0007|\u001B\\|\u009C)?|(?:\u001B\[|\u009B)[0-?]*[ -/]*[@-~]/gu;
export const oneLine = (line: string): string => {
  const plain = line.replaceAll(ESCAPES, "").replaceAll(/[^\P{Cc}\s]/gu, "");
  return redact(plain.replaceAll(/\s+/gu, " "));
};
const didNotRun = ({ conclusion }: FailedCheck) => ["skipped", "neutral"].includes(conclusion);

function actionsRunId({ htmlUrl }: FailedCheck, repo: string): string | undefined {
  const url = URL.parse(htmlUrl ?? "");
  if (url?.protocol !== "https:" || url.hostname.toLowerCase() !== "github.com") return undefined;
  if (repo === "")
    return /^\/[^/]+\/[^/]+\/actions\/runs\/([1-9]\d*)(?:\/|$)/u.exec(url.pathname)?.[1];
  const prefix = `/${repo}/actions/runs/`.toLowerCase();
  if (!url.pathname.toLowerCase().startsWith(prefix)) return undefined;
  return /^([1-9]\d*)(?:\/|$)/u.exec(url.pathname.slice(prefix.length))?.[1];
}

function rerunHint(failed: readonly FailedCheck[], repo: string): string {
  const ids = [...new Set(failed.flatMap((check) => actionsRunId(check, repo) ?? []))];
  const flag = repo === "" ? "" : ` --repo ${repo}`;
  const commands = ids.map((id) => `gh run rerun ${id} --failed${flag}`);
  const command = commands.join(" && ") || `gh run rerun <run-id> --failed${flag}`;
  return `if flaky, run ${command}; if already fixed on main, merge or rebase origin/main`;
}

export function formatPrChecksRejection(
  pr: number,
  head: string,
  repo: string,
  failed: readonly FailedCheck[],
): [rejected: string, next: string] {
  const items = failed.map(({ name, conclusion, htmlUrl }) =>
    [`${name}=${conclusion}`, htmlUrl ?? []].flat().join(" "),
  );
  const hints: string[] = [];
  if (failed.some(didNotRun))
    hints.push(
      `skipped or neutral required checks mean PR CI did not run on ${head} (e.g. draft marked ready without a new run): trigger PR CI on that head or push a new commit`,
    );
  const broken = failed.filter((check) => !didNotRun(check));
  if (broken.length > 0) hints.push(rerunHint(broken, repo));
  hints.push(
    `then re-enqueue with node engine/tooling/land-queue/cli.ts enqueue ${pr} --head <head-sha>`,
  );
  return [
    oneLine(`rejected: #${pr} pr-checks-failed (${items.join(", ")})`),
    oneLine(`next: ${hints.join("; ")}`),
  ];
}

export function formatPrChecksPendingNote(pr: number, pending: readonly PendingCheck[]): string {
  const items = pending.map(({ name, state }) => `${name}=${state}`).join(", ");
  return oneLine(
    `note: #${pr} required PR checks pending (${items}); queue will wait for green checks`,
  );
}
