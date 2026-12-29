import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, lstatSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { createActions, failedJobs } from "./actions.ts";
import { extractFailurePaths } from "./failure-paths.ts";
import type { GreenPair } from "./flaky-probe.ts";
import { git, hasCommit, isSha } from "./git-ops.ts";

const BOT = "github-actions[bot]";
const DAY = 86_400_000;
const OCCURRENCE =
  /^<!-- (flaky-occurrence|bisect-both-halves-green):(\d+):(\d+)(?::[a-f0-9]{64})? -->$/gmu;
const TEST_FILE = /^engine\/(?:[\w-][\w.-]*\/)*[\w-][\w.-]*\.test\.[cm]?tsx?$/u;
export type Message = { body: string | null; created_at: string; user?: { login: string } };
export type Issue = Message & {
  title: string;
  number: number;
  state: "open" | "closed";
  labels: { name: string }[];
  pull_request?: unknown;
};

const productionSource = (path: string) =>
  path.startsWith("engine/src/") &&
  /\.[cm]?tsx?$/u.test(path) &&
  !TEST_FILE.test(path) &&
  !/(?:^|\/)(?:fixtures?|test-helpers)(?:\/|\.)/u.test(path);

const bot = ({ user }: Message) => user?.login === BOT;
function issueFile({ title }: Issue): string {
  const path = title.replace(/^Flaky test: (?:engine\/)?/u, "engine/");
  return TEST_FILE.test(path) ? path : "";
}

export function evaluateGap(
  issue: Issue,
  comments: readonly Message[],
  paths: ReadonlySet<string>,
  closing: boolean,
  now: number,
  passesLint: () => boolean | undefined,
): "rule-gap" | "covered" | "prod-fix" | undefined {
  if (!paths.has(issueFile(issue))) {
    if (
      closing &&
      [...paths].some(productionSource) &&
      ![...paths].some((path) => TEST_FILE.test(path))
    )
      return "prod-fix";
    return;
  }
  const runs = new Set<string>();
  let rejectedBatch = false;
  for (const message of [issue, ...comments]) {
    const created = Date.parse(message.created_at);
    if (!bot(message) || !(created >= now - 30 * DAY && created <= now)) continue;
    for (const [, source, run] of (message.body ?? "").matchAll(OCCURRENCE)) {
      if (run !== undefined) runs.add(run);
      if (source === "bisect-both-halves-green") rejectedBatch = true;
    }
  }
  const green = passesLint();
  if (green === false) return "covered";
  if (green === true && (rejectedBatch || runs.size >= 2)) return "rule-gap";
  return undefined;
}

function forge(repo: string, token: string) {
  const get = async (path: string, method = "GET", body?: object, allowed?: number) => {
    const response = await fetch(`https://api.github.com/repos/${repo}/${path}`, {
      method,
      signal: AbortSignal.timeout(15_000),
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/vnd.github+json",
        "content-type": "application/json",
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    if (!response.ok && response.status !== allowed)
      throw new Error(`GitHub ${method} ${path} returned ${response.status}`);
    return response;
  };
  const pages = async <T>(path: string): Promise<T[]> => {
    const rows: T[] = [];
    for (let page = 1; page <= 10; page++) {
      const joiner = path.includes("?") ? "&" : "?";
      const response = await get(`${path}${joiner}per_page=100&page=${page}`);
      rows.push(...((await response.json()) as T[]));
      if (response.headers.get("link")?.includes('rel="next"') !== true) return rows;
    }
    throw new Error(`GitHub pagination limit reached for ${path}`);
  };
  return {
    get,
    issues: async (since: string) =>
      (
        await pages<Issue>(`issues?labels=flaky-test&state=all&since=${encodeURIComponent(since)}`)
      ).filter(
        (issue) => issue.pull_request === undefined && bot(issue) && issueFile(issue) !== "",
      ),
    comments: (issue: Issue) => pages<Message>(`issues/${issue.number}/comments`),
    comment: (issue: Issue, body: string) =>
      get(`issues/${issue.number}/comments`, "POST", { body }),
    label: async (name: string, color: string) => {
      const response = await get(`labels/${name}`, "GET", undefined, 404);
      if (response.status === 404) await get("labels", "POST", { name, color });
    },
  };
}

export async function record(
  repo: string,
  token: string,
  pair: GreenPair,
  root = ".",
): Promise<void> {
  const { run, attempt, base } = pair;
  if (!/^[1-9]\d*$/u.test(run) || !/^[1-9]\d*$/u.test(attempt) || !isSha(base))
    throw new Error("Invalid green bisection evidence");
  const actions = createActions(repo, token);
  const parent = await actions.run(Number(run));
  if (
    parent?.status !== "completed" ||
    parent.run_attempt !== Number(attempt) ||
    !["failure", "cancelled", "timed_out"].includes(parent.conclusion ?? "")
  ) {
    console.log(
      `bisect-both-halves-green: run ${run} no longer matches rejected attempt ${attempt}`,
    );
    return;
  }
  const jobs = failedJobs(await actions.badJobs(Number(run)));
  const tests = new Set(
    git(root, ["ls-tree", "-r", "--name-only", "-z", base])
      .split("\0")
      .filter((path) => TEST_FILE.test(path)),
  );
  const annotations = jobs.flatMap((job) => job.annotations ?? []);
  const logs = await Promise.all(
    jobs
      .filter(
        ({ name }) => name.startsWith("typescript / ") || name.startsWith("typescript-unit / "),
      )
      .slice(0, 3)
      .map(async ({ id }) => (id === undefined ? "" : actions.jobLogTail?.(id).catch(() => ""))),
  );
  const { primary, secondary, ambiguous } = extractFailurePaths(
    annotations,
    tests,
    logs.join("\n"),
  );
  const found = [...new Set([...primary, ...secondary])];
  const [file] = found;
  if (ambiguous || found.length !== 1 || file === undefined) {
    console.log(`bisect-both-halves-green: run ${run} has no unique test file on the probed base`);
    return;
  }

  const api = forge(repo, token);
  const issues = await api.issues("1970-01-01T00:00:00Z");
  const matching = issues.filter((issue) => issueFile(issue) === file);
  const issue = matching.find(({ state }) => state === "open") ?? matching[0];
  const marker = `<!-- bisect-both-halves-green:${run}:${attempt} -->`;
  const body = `${marker}\n\nThe batch failed in Actions run ${run}, attempt ${attempt}. Both follow-up probes passed validation. The failure may depend on how the full batch was combined.`;
  if (issue === undefined) {
    if (issues.filter(({ state }) => state === "open").length >= 10) {
      console.log("Flaky test pilot has 10 open issues. Triage them before creating more.");
      return;
    }
    await api.label("flaky-test", "fbca04");
    await api.get("issues", "POST", {
      title: `Flaky test: ${file.slice("engine/".length)}`,
      body,
      labels: ["flaky-test"],
    });
    return;
  }
  const messages = [issue, ...(await api.comments(issue))].filter(bot);
  if (messages.some((item) => item.body?.includes(marker) === true)) return;
  if (issue.state === "closed") await api.get(`issues/${issue.number}`, "PATCH", { state: "open" });
  await api.comment(issue, body);
}

function canLintBefore(root: string, before: string, file: string): boolean {
  if (
    !TEST_FILE.test(file) ||
    !/^100(?:644|755) blob /u.test(git(root, ["ls-tree", before, "--", file]))
  )
    return false;
  const stat = lstatSync(join(root, file), { throwIfNoEntry: false });
  return stat?.isFile() === true;
}

export function lintBefore(root: string, before: string, file: string): boolean | undefined {
  if (!canLintBefore(root, before, file)) return;
  const full = join(root, file);
  // The current checkout supplies the pinned lint config, plugins, and original file location.
  const current = readFileSync(full);
  const previous = execFileSync("git", ["--no-replace-objects", "show", `${before}:${file}`], {
    cwd: root,
    timeout: 10_000,
  });
  try {
    writeFileSync(full, previous);
    const { GH_TOKEN: _token, ...env } = process.env;
    const result = spawnSync(
      "./node_modules/.bin/oxlint",
      ["--deny-warnings", "--format=json", file.slice("engine/".length)],
      {
        cwd: join(root, "engine"),
        env,
        encoding: "utf8",
        timeout: 20_000,
      },
    );
    if (result.error) throw result.error;
    const parsed = JSON.parse(result.stdout) as {
      diagnostics?: { code?: string }[];
      number_of_files?: number;
    };
    if (parsed.number_of_files !== 1) throw new Error(`Oxlint did not check ${file}`);
    if (result.status === 0 && parsed.diagnostics?.length === 0) return true;
    if (result.status === 1 && (parsed.diagnostics?.length ?? 0) > 0) {
      // The old test may refer to symbols removed by the fix. Compiler errors do not prove lint coverage.
      if (parsed.diagnostics?.some(({ code }) => /(?:^|\()TS\d+\b/u.test(code ?? "")) === true)
        return undefined;
      return false;
    }
    throw new Error(`Oxlint could not evaluate ${file}`);
  } finally {
    writeFileSync(full, current);
  }
}

function closingRefs(text: string): Set<number> {
  return new Set(
    [...text.matchAll(/\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s+#([1-9]\d*)\b/giu)].map(
      (match) => Number(match[1]),
    ),
  );
}

async function pushClosures(
  api: ReturnType<typeof forge>,
  root: string,
  range: string,
  issues: readonly Issue[],
): Promise<Set<number>> {
  const closing = closingRefs(git(root, ["log", "--format=%B", range]));
  if (!issues.some((issue) => issue.state === "closed" && !closing.has(issue.number)))
    return closing;

  for (const line of git(root, ["log", "--first-parent", "--format=%H %s", range]).split("\n")) {
    const match = /^([a-f0-9]{40}) .* \(#([1-9]\d*)\)$/u.exec(line);
    if (match?.[2] === undefined) continue;
    const response = await api.get(`pulls/${match[2]}`, "GET", undefined, 404);
    if (response.status === 404) continue;
    const pull = (await response.json()) as { merge_commit_sha: string; body: string | null };
    if (pull.merge_commit_sha === match[1])
      for (const number of closingRefs(pull.body ?? "")) closing.add(number);
  }
  return closing;
}

export async function checkPush(
  repo: string,
  token: string,
  before: string,
  after: string,
  now: number,
  root = ".",
  options?: { deferLint?: boolean },
): Promise<{ needsLint: boolean }> {
  if (!isSha(before) || !isSha(after)) throw new Error("Expected both GitHub push endpoints");
  if (before === "0".repeat(40) || !hasCommit(root, before)) {
    console.log(
      "Previous main commit unavailable; check the push history before evaluating rule gaps.",
    );
    return { needsLint: false };
  }
  const paths = new Set(
    git(root, ["diff", "--no-renames", "--name-only", "-z", before, after]).split("\0"),
  );
  const production = [...paths].some(productionSource);
  if (!production && ![...paths].some((path) => TEST_FILE.test(path))) return { needsLint: false };
  const api = forge(repo, token);
  const issues = await api.issues(new Date(now - 30 * DAY).toISOString());
  if (issues.length === 0) return { needsLint: false };
  const range = `${before}..${after}`;
  const closing = await pushClosures(api, root, range, issues);
  const deferLint = options?.deferLint === true;
  let needsLint = false;
  for (const issue of issues) {
    const file = issueFile(issue);
    const closes = closing.has(issue.number);
    if (!closes && (issue.state !== "open" || !paths.has(file))) continue;
    if (issue.labels.some(({ name }) => name === "rule-gap")) continue;
    const comments = await api.comments(issue);
    const marker = `<!-- flaky-fix:${after} -->`;
    if (comments.some((message) => bot(message) && message.body?.includes(marker) === true))
      continue;
    const result = evaluateGap(issue, comments, paths, closes, now, () => {
      if (!canLintBefore(root, before, file)) return undefined;
      if (deferLint) {
        needsLint = true;
        return undefined;
      }
      return lintBefore(root, before, file);
    });
    if (result === undefined) continue;
    await publishGap(api, issue, result, before, after, marker);
  }
  return { needsLint };
}

async function publishGap(
  api: ReturnType<typeof forge>,
  issue: Issue,
  result: NonNullable<ReturnType<typeof evaluateGap>>,
  before: string,
  after: string,
  marker: string,
): Promise<void> {
  if (result === "rule-gap" || result === "prod-fix") {
    const labels = result === "rule-gap" ? ["rule-gap", "ready"] : ["prod-fix"];
    for (const label of labels) await api.label(label, "ededed");
    if (result === "rule-gap") {
      if (issue.state === "closed")
        await api.get(`issues/${issue.number}`, "PATCH", { state: "open" });
      if (issue.labels.some(({ name }) => name === "prod-fix"))
        await api.get(`issues/${issue.number}/labels/prod-fix`, "DELETE", undefined, 404);
    }
    await api.get(`issues/${issue.number}/labels`, "POST", { labels });
  }
  const note = result === "covered" ? "The pre-fix test failed blocking lint." : result;
  await api.comment(issue, `${marker}\n\n${note} (${before} → ${after}).`);
}

if (import.meta.main) {
  const {
    GITHUB_REPOSITORY: repo,
    GH_TOKEN: token,
    GREEN_PAIR,
    BEFORE,
    AFTER,
    GITHUB_OUTPUT,
  } = process.env;
  if (repo === undefined || repo === "" || token === undefined || token === "")
    throw new Error("Set GITHUB_REPOSITORY and GH_TOKEN");
  if (GREEN_PAIR !== undefined && GREEN_PAIR !== "")
    await record(repo, token, JSON.parse(GREEN_PAIR) as GreenPair);
  else {
    const deferLint = process.argv.includes("--defer-lint");
    const { needsLint } = await checkPush(repo, token, BEFORE ?? "", AFTER ?? "", Date.now(), ".", {
      deferLint,
    });
    if (deferLint && GITHUB_OUTPUT !== undefined && GITHUB_OUTPUT !== "")
      appendFileSync(GITHUB_OUTPUT, `needs_lint=${needsLint ? "true" : "false"}\n`);
  }
}
