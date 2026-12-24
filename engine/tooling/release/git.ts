import { spawnSync } from "node:child_process";

export type Git = (
  args: readonly string[],
  options?: { env?: Record<string, string>; input?: string; timeout?: number },
) => string;

const utf8 = new TextDecoder("utf-8", { fatal: true });

function spawnGit(repo: string, args: readonly string[], options: Parameters<Git>[1] = {}) {
  return spawnSync("git", ["-C", repo, ...args], {
    env: { ...process.env, ...options.env },
    input: options.input ?? "",
    maxBuffer: 1 << 30,
    timeout: options.timeout,
  });
}

export function gitAt(repo: string): Git {
  return (args, options) => {
    const result = spawnGit(repo, args, options);
    if (result.status !== 0) {
      const detail = result.error?.message ?? String(result.stderr).trim();
      throw new Error(`git ${args.join(" ")} failed: ${detail}`);
    }
    return utf8.decode(result.stdout);
  };
}

export function isAncestor(repo: string, older: string, newer: string): boolean {
  const result = spawnGit(repo, ["merge-base", "--is-ancestor", older, newer]);
  if (result.status === 0 || result.status === 1) return result.status === 0;
  throw new Error(`git merge-base --is-ancestor failed: ${String(result.stderr).trim()}`);
}
