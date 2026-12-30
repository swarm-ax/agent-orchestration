import { realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";

import { runGit } from "../../core/git-exec.ts";
import { spawnTextExec } from "../../core/git-text.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { ledgerClaims } from "./ownership-ledger.ts";
import { planClaims } from "./ownership-local.ts";
import { checkoutMentions } from "./ownership-mentions.ts";
import { readSessions, sessionsCommandEnv } from "./ownership-sessions.ts";
import {
  locators,
  object,
  ownershipAssets,
  text,
  type Claim,
  type Row,
} from "./ownership-source.ts";

const lifetime = 15 * 60_000;
const usage = "Usage: orch worktrees ownership --repo-dir DIR [--sessions-file PATH] --json";
const terminal = new Set([
  "completed",
  "closed",
  "cancelled",
  "failed",
  "rolled_back",
  "settled",
  "archived",
  "deleted",
]);

function sessionLocators(
  row: Row,
  id: string,
  state: string,
  running: boolean,
  repo: string,
): Claim[] {
  const { checkout, run, settled, archived, deleted, resumable, retry, pendingBackgroundTasks } =
    row;
  if (checkout !== undefined && checkout !== "none") throw new Error("invalid session checkout");
  if (pendingBackgroundTasks != null && !Array.isArray(pendingBackgroundTasks))
    throw new Error("invalid session background tasks");
  if (run != null && !text(run)) throw new Error("invalid session run state");
  const clear =
    !running &&
    terminal.has(state) &&
    (settled === true || archived === true || deleted === true) &&
    [resumable, retry].every((flag) => flag === false || flag === undefined) &&
    (pendingBackgroundTasks?.length ?? 0) === 0;
  if (checkout === "none") {
    if ([row.path, row.admin_dir, row.branch, row.pr].some((v) => v !== undefined))
      throw new Error("session with checkout none has an ownership locator");
    return [];
  }
  const missingPath =
    !clear && (!running || row.branch !== undefined)
      ? (path: string) =>
          process.stderr.write(
            `note: sessions: checkout for ${id} is missing (${JSON.stringify(path)})\n`,
          )
      : undefined;
  return locators(row, id, clear ? "clear" : "active", repo, missingPath);
}

function sessionClaims(snapshot: Row, repo: string) {
  if (snapshot.complete !== true || !Array.isArray(snapshot.sessions))
    throw new Error("incomplete sessions export");
  const seen = new Set<string>();
  const rows = snapshot.sessions.map((entry: unknown) => {
    const row = object(entry);
    const { id, state } = row;
    if (!text(id) || !text(state) || seen.has(id)) throw new Error("invalid session");
    seen.add(id);
    return { row, id, state };
  });
  const claims = rows.flatMap(({ row, id, state }) => {
    const running = state === "running" || row.run === "running";
    const child = row.child_thread_id;
    if (
      running &&
      (row.kind === "subagent" || child !== undefined) &&
      (!text(child) || child === id || !seen.has(child))
    )
      throw new Error("unresolved running subagent");
    return sessionLocators(row, id, state, running, repo);
  });
  return { claims, ids: seen };
}
/** A path git printed, without its delimiter only: a directory name may end in a space. */
export function printedPath(stdout: Uint8Array): string {
  const end = stdout[stdout.length - 1] === 0x0a ? stdout.length - 1 : stdout.length;
  return new TextDecoder("utf-8", { ignoreBOM: true }).decode(stdout.subarray(0, end));
}

export function repository(dir: string): string {
  const options = { cwd: dir, env: process.env, keepEnv: [], timeoutMs: 5000 };
  const git = (...args: string[]) => runGit(spawnTextExec, args, options);
  const result = git("rev-parse", "--path-format=absolute", "--git-common-dir");
  if (result.code !== 0) throw new Error("repository unavailable");
  const common = realpathSync(printedPath(result.stdoutBytes));
  const origin = git("config", "--get", "remote.origin.url");
  if (origin.code === 1 || origin.stdout.startsWith("file://")) return dirname(common);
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
  const now = Date.now();
  let observed = now;
  const claims: Claim[] = [];
  const sources: { id: string; status: "ok" | "failed" }[] = [];
  const collect = (id: string, read: () => Claim[]) => {
    try {
      claims.push(...read());
      sources.push({ id, status: "ok" });
    } catch (error) {
      sources.push({ id, status: "failed" });
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`ownership: ${id}: ${message}\n`);
    }
  };
  const { file, config } = ownershipAssets();
  // Read first: the ledger depends on whether the export is valid. It is still reported last.
  let live: ReturnType<typeof sessionClaims> | undefined;
  let failure: unknown;
  const command = process.env[sessionsCommandEnv];
  const hasSessions = sessions !== undefined || command !== undefined;
  if (hasSessions)
    try {
      const snapshot = readSessions(dir, sessions, command ?? "");
      const readAt = Date.now();
      const at = Date.parse(text(snapshot.observed_at) ? snapshot.observed_at : "");
      if (
        snapshot.repo !== repo ||
        !(at <= readAt) ||
        new Date(at).toISOString() !== snapshot.observed_at
      )
        throw new Error("invalid sessions observation");
      observed = at;
      if (readAt >= at + lifetime) throw new Error("stale sessions export");
      live = sessionClaims(snapshot, repo);
    } catch (error) {
      failure = error;
    }
  const host = { mentions: checkoutMentions(dir, repo), ids: live?.ids };
  collect("plans", () => planClaims(file, repo, config, host));
  collect("ledger", () => ledgerClaims(file, repo, config, live !== undefined));
  if (hasSessions)
    collect("sessions", () => {
      if (live === undefined) throw failure;
      return live.claims;
    });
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
Plans and ledger are read alongside assets. An active plan item needs a Branch or path, unless a valid export lists all its threads. A valid export covers ledger runs without a locator; without one, those under 24 h old leave the snapshot incomplete. Sessions require a complete, repository-scoped export less than 15 minutes old.
Use --sessions-file or set ${sessionsCommandEnv} to a JSON argv array. The exporter receives --repo-dir DIR --json.
Sessions export: {repo, complete, observed_at, sessions: [{id, state, settled?, archived?, deleted?, resumable?, retry?, run?, pendingBackgroundTasks?, checkout?: "none", path?, admin_dir?, branch?, pr?}]}.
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
