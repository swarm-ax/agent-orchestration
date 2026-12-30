import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

import { git, isSha, redact } from "./git-ops.ts";
import type { CommitStatus } from "./github.ts";

const CONTEXT = "ao/review-gate";
const FORMAT =
  /^v1 pr=#([1-9]\d*) mode=(review|release) risk=([lmh]) rounds=(0|[1-9]\d*) xfam=([01]) base=([a-f0-9]{12})$/u;

type Gate = { pr: number; mode: string; risk: string; rounds: number; xfam: number; base: string };
export function parseReviewGateStatus(status: unknown): Gate | null {
  if (status === null || typeof status !== "object") return null;
  const { context, state, description } = status as Partial<CommitStatus>;
  if (context !== CONTEXT || state !== "success" || typeof description !== "string") return null;
  const match = FORMAT.exec(description);
  if (!match || description.length > 140) return null;
  const [, pr, mode = "", risk = "", rounds, xfam, base = ""] = match;
  if (!Number.isSafeInteger(Number(pr)) || !Number.isSafeInteger(Number(rounds))) return null;
  if (mode === "release" && (risk !== "l" || rounds !== "0" || xfam !== "0")) return null;
  return { pr: Number(pr), mode, risk, rounds: Number(rounds), xfam: Number(xfam), base };
}

export type GateOptions = Partial<Record<"risk" | "ref" | "plan-ref" | "repo-dir", string>> & {
  "mechanical-release"?: boolean;
};
type Pull = { number: number; baseSha: string; headSha: string };
function execute(bin: string, args: string[], cwd: string) {
  const result = spawnSync(bin, args, { cwd, encoding: "utf8", timeout: 120_000 });
  if (result.status !== 0) {
    const message = [result.stdout, result.stderr, result.error?.message]
      .filter(Boolean)
      .join("\n");
    throw new Error(redact(message.trim() || `action: retry ${bin} ${args[0]}`));
  }
  return result.stdout;
}

function checkRelease(dir: string, { headSha, baseSha }: Pull, run: typeof execute) {
  // Release automation may be running from main, not the generated release commit.
  const range = `${baseSha}...${headSha}`;
  const files = git(dir, ["diff", "--no-renames", "--name-only", "-z", range])
    .split("\0")
    .filter(Boolean);
  const allowed =
    /^(?:changes\/[^/]+\.md|\.claude-plugin\/plugin\.json|tools\/suite-weights\.json|skills\/agent-orchestration\/(?:SKILL\.md|references\/changelog(?:-archive-[\d.]+)?\.md))$/u;
  if (!files.length || files.some((path) => !allowed.test(path)))
    throw new Error("action: remove non-release changes or enqueue without --mechanical-release");
  const temp = mkdtempSync(join(tmpdir(), "ao-release-"));
  const checkout = join(temp, "head");
  try {
    git(dir, ["worktree", "add", "--detach", checkout, headSha]);
    try {
      const output = run(
        "python3",
        [
          "-I",
          "tools/repo.py",
          "check-pr",
          "--root",
          checkout,
          "--base",
          baseSha,
          "--body-file",
          "/dev/null",
        ],
        dir,
      );
      if (!output.trimEnd().endsWith("ok: mechanical release matches the pending fragments"))
        throw new Error(
          "action: regenerate the mechanical release with python3 tools/repo.py release",
        );
    } finally {
      git(dir, ["worktree", "remove", "--force", checkout]);
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

export function reviewGate(
  repo: string,
  pull: Pull,
  options: GateOptions,
  run = execute,
): CommitStatus {
  const { number, baseSha, headSha } = pull;
  const dir = resolve(options["repo-dir"] ?? ".");
  const release = options["mechanical-release"] === true;
  const risk = release ? "low" : (options.risk ?? "medium");
  if (!["low", "medium", "high"].includes(risk)) throw new Error("use --risk low|medium|high");
  if (!isSha(baseSha)) throw new Error("missing base SHA; action: retry enqueue");
  let output = "";
  if (release) checkRelease(dir, pull, run);
  else {
    const bin =
      process.env["AO_ORCH_BIN"] ??
      join(homedir(), ".agents/skills/agent-orchestration/scripts/orch");
    if (!isAbsolute(bin)) throw new Error("set AO_ORCH_BIN to the absolute installed orch path");
    const target = `github.com/${repo}#${number}`;
    const plan = options["plan-ref"];
    const args = [
      "land-check",
      "--base",
      baseSha,
      "--head",
      headSha,
      "--risk",
      risk,
      "--ref",
      options.ref ?? target,
      "--repo",
      dir,
      "--repo-name",
      repo.split("/").at(-1) ?? repo,
    ];
    if (plan !== undefined)
      args.push("--plan-ref", plan, "--adapter", "github", "--target", target);
    output = run(bin, args, dir);
  }
  const rounds = /(?:^|\s)rounds=(0|[1-9]\d{0,8})(?=\s|$)/u.exec(output)?.[1] ?? "0";
  const xfam = /(?:^|\s)xfam=([01])(?=\s|$)/u.exec(output)?.[1] ?? "0";
  const mode = release ? "release" : "review";
  const description = `v1 pr=#${number} mode=${mode} risk=${risk[0]} rounds=${rounds} xfam=${xfam} base=${baseSha.slice(0, 12)}`;
  const status = { context: CONTEXT, state: "success", description };
  if (!parseReviewGateStatus(status))
    throw new Error("invalid review status; action: verify PR and base SHA");
  return status;
}
