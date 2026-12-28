import { execFileSync } from "node:child_process";
export const deadlines = { fetchMs: 60_000, pushMs: 120_000 };
const SECRETS =
  /(?<=:\/\/)[^/\s]+(?=@)|x-access-token:[^@\s'"]+|gh[pousr]_\w+|github_pat_\w+|Bearer [^\s'"]+/gu;
export const redact = (text: string): string => text.replaceAll(SECRETS, "***");
export const isSha = (v: unknown): boolean => typeof v === "string" && /^[0-9a-f]{40}$/u.test(v);
export function git(repo: string, args: string[], input?: string): string {
  const low = { GIT_HTTP_LOW_SPEED_LIMIT: "1", GIT_HTTP_LOW_SPEED_TIME: "60" };
  try {
    return execFileSync("git", ["--no-replace-objects", ...args], {
      cwd: repo,
      encoding: "utf8",
      input,
      stdio: "pipe",
      timeout: args[0] === "push" ? deadlines.pushMs : deadlines.fetchMs,
      maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, ...low, GIT_TERMINAL_PROMPT: "0" },
    }).trim();
  } catch (error) {
    const { message, status } = error as Error & { status?: number };
    throw Object.assign(new Error(redact(message)), { status });
  }
}
export const isShallow = (repo: string): boolean =>
  git(repo, ["rev-parse", "--is-shallow-repository"]) !== "false";
export function hasCommit(repo: string, sha: string): boolean {
  return git(repo, ["cat-file", "--batch-check"], sha).split(" ")[1] === "commit";
}
type Shas = string[];
export function fetchBaseAndHeads(repo: string, remote: string, base: string, shas: Shas): string {
  const tracking = `refs/remotes/${remote}/${base}`;
  const flags = ["--no-tags", ...(isShallow(repo) ? ["--unshallow"] : [])];
  git(repo, ["fetch", ...flags, "--", remote, `+refs/heads/${base}:${tracking}`, ...shas]);
  const missing = shas.find((sha) => !hasCommit(repo, sha));
  if (missing !== undefined) throw new Error(`head ${missing} is not a fetched commit`);
  return git(repo, ["rev-parse", "--verify", `${tracking}^{commit}`]);
}
export function pushCandidate(repo: string, remote: string, sha: string, branch: string): void {
  git(repo, ["push", "--", remote, `${sha}:refs/heads/${branch}`]);
}
export function pushAtomicLand(
  ...[repo, remote, sha, base, main, temp]: [string, string, string, string, string, string]
): void {
  if (sha === base || !isSha(sha) || !isSha(base) || !isAncestor(repo, base, sha))
    throw new Error(`refusing to land ${sha}: it is not a new descendant of base ${base}`);
  const tip = git(repo, ["ls-remote", "--", remote, `refs/heads/${main}`]).split(/\s+/u)[0] ?? "";
  if (tip !== base) throw new Error(`refusing to land ${sha}: ${main} is at ${tip}, not ${base}`);
  const lease = `--force-with-lease=refs/heads/${main}:${base}`;
  const refs = [`${sha}:refs/heads/${main}`, `:refs/heads/${temp}`];
  git(repo, ["push", "--atomic", lease, "--", remote, ...refs]);
}
export function isAncestor(repo: string, ancestor: string, descendant: string): boolean {
  try {
    git(repo, ["merge-base", "--is-ancestor", ancestor, descendant]);
    return true;
  } catch (error) {
    if ((error as { status?: number }).status === 1) return false;
    throw error;
  }
}
export function deleteRemoteBranch(repo: string, remote: string, branch: string): void {
  const ref = `refs/heads/${branch}`;
  if (git(repo, ["ls-remote", "--", remote, ref]) !== "")
    git(repo, ["push", "--", remote, `:${ref}`]);
}
