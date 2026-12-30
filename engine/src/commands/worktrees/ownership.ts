import { resolve } from "node:path";
import { parseArgs } from "node:util";

// Keep the exporter runner out of the forge entry's import graph to preserve blocking stdin.
import { runBounded } from "../../host/discovery-process.ts";
import { isArgv } from "../../supervision/adapter-command.ts";
import { ledgerClaims } from "./ownership-ledger.ts";
import { planClaims } from "./ownership-local.ts";
import { checkoutMentions } from "./ownership-mentions.ts";
import {
  bytes,
  locators,
  object,
  ownershipAssets,
  repository,
  sessionsCommandEnv,
  text,
  type Claim,
  type Row,
} from "./ownership-source.ts";

const lifetime = 15 * 60_000;
const usage = "Usage: orch worktrees ownership --repo-dir DIR [--sessions-file PATH] --json";
const terminal = new Set(["completed", "closed", "cancelled", "failed", "rolled_back"]);

function sessionLocators(
  row: Row,
  id: string,
  state: string,
  running: boolean,
  repo: string,
): { clear: boolean; claims: Claim[] } {
  const { checkout, run, settled, resumable, retry, pendingBackgroundTasks } = row;
  if (
    pendingBackgroundTasks !== undefined &&
    pendingBackgroundTasks !== null &&
    !Array.isArray(pendingBackgroundTasks)
  )
    throw new Error("invalid session background tasks");
  if (run !== undefined && run !== null && !text(run)) throw new Error("invalid session run state");
  const clear =
    !running &&
    terminal.has(state) &&
    settled === true &&
    [resumable, retry].every((flag) => flag === false || flag === undefined) &&
    (pendingBackgroundTasks?.length ?? 0) === 0;
  if (checkout === "none") {
    if ([row.path, row.admin_dir, row.branch, row.pr].some((v) => v !== undefined))
      throw new Error("session with checkout none has an ownership locator");
    return { clear, claims: [] };
  }
  if (checkout !== undefined) throw new Error("invalid session checkout");
  const missingPath =
    !clear && (!running || row.branch !== undefined)
      ? (path: string) =>
          process.stderr.write(
            `note: sessions: checkout for ${id} is missing (${JSON.stringify(path)})\n`,
          )
      : undefined;
  return { clear, claims: locators(row, id, clear ? "clear" : "active", repo, missingPath) };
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
  let active = 0;
  const claims = rows.flatMap(({ row, id, state }) => {
    const running = state === "running" || row.run === "running";
    const child = row.child_thread_id;
    if (
      running &&
      (row.kind === "subagent" || child !== undefined) &&
      (!text(child) || child === id || !seen.has(child))
    )
      throw new Error("unresolved running subagent");
    const session = sessionLocators(row, id, state, running, repo);
    if (!session.clear) active += 1;
    return session.claims;
  });
  return { claims, ids: seen, active };
}
const passed = [
  "PATH",
  "HOME",
  "LANG",
  "LC_ALL",
  "TMPDIR",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
  "XDG_RUNTIME_DIR",
  "T3_USERDATA_DIR",
];

function exportSessions(dir: string, command: string): string {
  const action = `fix ${sessionsCommandEnv} (a JSON argv array) and rerun`;
  let argv: string[];
  try {
    argv = JSON.parse(command) as string[];
    if (!isArgv(argv)) throw new Error();
  } catch {
    throw new Error(action);
  }
  const env: NodeJS.ProcessEnv = {};
  for (const key of passed) env[key] = process.env[key];
  const [file = "", ...args] = argv;
  const result = runBounded(file, [...args, "--repo-dir", dir, "--json"], {
    cwd: dir,
    env,
    timeoutMs: 5_000,
    maxBytes: 8 * 1024 * 1024,
  });
  if (result.errorCode === "ETIMEDOUT") throw new Error(`exporter timed out; ${action}`);
  if (result.status !== 0 || result.errorCode !== undefined)
    throw new Error(`exporter failed; ${action}`);
  if (result.stdout.includes("\ufffd")) throw new Error(`unreadable exporter output; ${action}`);
  return result.stdout;
}

function readSessions(dir: string, file: string | undefined, command: string): Row {
  const json =
    file === undefined
      ? exportSessions(dir, command)
      : new TextDecoder("utf-8", { fatal: true }).decode(bytes(file));
  const snapshot = object(JSON.parse(json));
  if (snapshot.ok === undefined && snapshot.data === undefined) return snapshot;
  if (snapshot.schema !== 1 || snapshot.ok !== true) throw new Error("invalid sessions envelope");
  return object(snapshot.data);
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
  let recentUnlocated = 0;
  collect("ledger", () => {
    const ledger = ledgerClaims(file, repo, config);
    recentUnlocated = ledger.recentUnlocated;
    if (live === undefined && ledger.first !== undefined)
      throw new Error(
        `${ledger.first} has no ownership locator (${recentUnlocated} from the last 24 h); ` +
          "record its review-round or a complete with its run_id",
      );
    return ledger.claims;
  });
  if (hasSessions)
    collect("sessions", () => {
      if (live === undefined) throw failure;
      return live.claims;
    });
  const active = live?.active ?? 0;
  const idle = active === 0 && recentUnlocated === 0;
  if (!idle)
    process.stderr.write(
      `note: active sessions (${active}) or recent unlocated ledger attempts (${recentUnlocated}) require ` +
        'swarmready-tools support for unclaimed: "unknown" to evaluate unattributed checkouts safely. Retry when both counts are zero.\n',
    );
  process.stdout.write(
    JSON.stringify({
      repo,
      observed_at: new Date(observed).toISOString(),
      valid_until: new Date(observed + lifetime).toISOString(),
      complete: idle && sources.every(({ status }) => status === "ok"),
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
Plans and ledger are read alongside assets. An active plan item needs a Branch or path, unless a valid export lists all its threads. Active sessions and open ledger runs under 24 h old without a locator leave the snapshot incomplete. Sessions require a complete, repository-scoped export less than 15 minutes old.
Use --sessions-file PATH to preview a saved export. For retirement, set ${sessionsCommandEnv} to a JSON argv array that produces a fresh observation on each call. The exporter receives --repo-dir DIR --json.
Sessions export (plain JSON or in data of a successful SwarmReady v1 envelope): {repo, complete, observed_at, sessions: [{id, state, settled?, resumable?, retry?, run?, pendingBackgroundTasks?, checkout?: "none", path?, admin_dir?, branch?, pr?}]}.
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
