import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";

import { assetsPath } from "../../core/assets.ts";
import { runGit } from "../../core/git-exec.ts";
import { spawnTextExec } from "../../core/git-text.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { ledgerClaims, planClaims } from "./ownership-local.ts";
import { bytes, locators, object, text, type Claim } from "./ownership-source.ts";

const lifetime = 15 * 60_000;
const usage = "Usage: orch worktrees ownership --repo-dir DIR [--sessions-file PATH] --json";
const terminal = new Set(["completed", "closed", "cancelled", "failed", "rolled_back"]);
function sessionClaims(path: string, repo: string, now: number): Claim[] {
  const snapshot = object(
    JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes(path))),
  );
  const observed = Date.parse(text(snapshot.observed_at) ? snapshot.observed_at : "");
  if (
    snapshot.repo !== repo ||
    snapshot.complete !== true ||
    !Array.isArray(snapshot.sessions) ||
    !(observed <= now && now < observed + lifetime) ||
    new Date(observed).toISOString() !== snapshot.observed_at
  )
    throw new Error("incomplete sessions export");
  const ids = new Set<string>();
  return snapshot.sessions.flatMap((entry: unknown) => {
    const row = object(entry);
    const { id, state, settled, resumable, retry } = row;
    if (!text(id) || !text(state) || ids.has(id)) throw new Error("invalid session");
    ids.add(id);
    const clear = terminal.has(state) && settled === true && resumable !== true && retry !== true;
    return locators(row, id, clear ? "clear" : "active", repo);
  });
}
function repository(dir: string): string {
  const git = (...args: string[]) =>
    runGit(spawnTextExec, args, {
      cwd: dir,
      env: process.env,
      keepEnv: [],
      timeoutMs: 5000,
    });
  const result = git("rev-parse", "--path-format=absolute", "--git-common-dir");
  if (result.code !== 0) throw new Error("repository unavailable");
  const common = realpathSync(result.stdout.trimEnd());
  const origin = git("config", "--get", "remote.origin.url");
  if (origin.code === 1) return dirname(common);
  if (origin.code !== 0) throw new Error("origin unavailable");
  const remote = origin.stdout.trimEnd();
  const match = pythonRegex(
    String.raw`^(?:(?:https?|ssh|git)://(?:[^/@]+@)?([^/]+)/|[^@/]+@([^:/]+):)([^\s?#]+)\Z`,
  ).exec(remote);
  if (match === null && remote.includes(":")) throw new Error("unsupported origin");
  if (match === null) return dirname(common);
  const [, host, scpHost, path] = match;
  return `${host ?? scpHost}/${path?.replace(pythonRegex(String.raw`(?:\.git)?/?\Z`), "")}`.toLowerCase();
}
function emit(dir: string, sessions: string | undefined): void {
  const repo = repository(dir);
  if (!text(repo)) throw new Error("invalid repository");
  const observed = Date.now();
  const claims: Claim[] = [];
  const sources: { id: string; status: "ok" | "failed" }[] = [];
  const collect = (id: string, read: () => Claim[]) => {
    try {
      claims.push(...read());
      sources.push({ id, status: "ok" });
    } catch {
      sources.push({ id, status: "failed" });
    }
  };
  const home = dirname(resolve(assetsPath(process.env, homedir())));
  collect("plans", () => planClaims(home, repo));
  collect("ledger", () => ledgerClaims(home, repo));
  if (sessions !== undefined) collect("sessions", () => sessionClaims(sessions, repo, observed));
  process.stdout.write(
    JSON.stringify({
      repo,
      observed_at: new Date(observed).toISOString(),
      valid_until: new Date(observed + lifetime).toISOString(),
      complete: sources.every(({ status }) => status === "ok"),
      sources,
      claims,
    }) + "\n",
  );
}
export function runOwnership(args: string[]): number {
  try {
    const { values } = parseArgs({
      args,
      options: {
        "repo-dir": { type: "string" },
        "sessions-file": { type: "string" },
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    });
    if (values.help === true) {
      process.stdout.write(`${usage}
Repository ID is origin host/path or the canonical local repository root.
Plans and ledger live beside the configured assets file.
Sessions export: {repo, complete, observed_at, sessions: [{id, state, settled?, resumable?, retry?, path?, admin_dir?, branch?, pr?}]}.
Supply a complete repository export with a UTC millisecond timestamp less than 15 minutes old.
`);
      return 0;
    }
    if (!text(values["repo-dir"]) || values.json !== true) throw new Error("missing arguments");
    emit(resolve(values["repo-dir"]), values["sessions-file"]);
    return 0;
  } catch {
    process.stderr.write(usage + "\nAction: supply a readable Git checkout and retry.\n");
    return 2;
  }
}
