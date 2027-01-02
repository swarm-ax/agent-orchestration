import { basename, isAbsolute, resolve } from "node:path";
import { parseArgs } from "node:util";

// Keep the exporter runner out of the forge entry's import graph to preserve blocking stdin.
import { runBounded } from "../../host/discovery-process.ts";
import { isArgv } from "../../supervision/adapter-command.ts";
import { ledgerClaims } from "./ownership-ledger.ts";
import { planClaims, reason, type OrphanThreadDiagnostic } from "./ownership-local.ts";
import { checkoutMentions } from "./ownership-mentions.ts";
import {
  bytes,
  locators,
  missingSessionsAction,
  object,
  ownershipAssets,
  repository,
  exportTimeoutMs,
  sessionsCommandEnv,
  timeoutEnv,
  t3SessionsSetup,
  text,
  type Claim,
  type Row,
} from "./ownership-source.ts";
import { recordOwnershipStatus, type OwnershipSource } from "./ownership-status.ts";
import { locateSwarmready, requireVerified } from "./swarmready-bin.ts";

const lifetime = 15 * 60_000;
const usage = "Usage: orch worktrees ownership --repo-dir DIR [--sessions-file PATH] --json";
const terminal = new Set(["completed", "closed", "cancelled", "failed", "rolled_back"]);

function sessionLocators(
  row: Row,
  id: string,
  state: string,
  running: boolean,
  repo: string,
): Claim[] {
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
    if (
      [row.path, row.admin_dir, row.branch, row.pr, row.name, row.title].some(
        (v) => v !== undefined,
      )
    )
      throw new Error("session with checkout none has an ownership locator");
    return [];
  }
  if (checkout !== undefined) throw new Error("invalid session checkout");
  const missingPath =
    !clear && (!running || row.branch !== undefined)
      ? (path: string) =>
          process.stderr.write(
            `note: sessions: checkout for ${id} is missing (${JSON.stringify(path)})\n`,
          )
      : undefined;
  return locators(row, id, clear ? "clear" : "active", repo, missingPath);
}

function ownershipRowKey(row: Row): string {
  return JSON.stringify({
    state: row.state,
    run: row.run,
    settled: row.settled,
    resumable: row.resumable,
    retry: row.retry,
    pendingBackgroundTasks: Array.isArray(row.pendingBackgroundTasks)
      ? row.pendingBackgroundTasks.length
      : row.pendingBackgroundTasks,
    kind: row.kind,
    child_thread_id: row.child_thread_id,
    checkout: row.checkout,
    path: row.path,
    admin_dir: row.admin_dir,
    branch: row.branch,
    pr: row.pr,
  });
}

type SessionSnapshot = {
  claims: Claim[];
  ids: Set<string>;
  rows: Map<string, string>;
  children: Map<string, string>;
  parents: Map<string, string[]>;
  locators: Map<string, string[]>;
  byLocator: Map<string, string[]>;
};

const scalar = (value: unknown): string =>
  typeof value === "string" || typeof value === "number" ? String(value) : "";

function rowLocatorKeys(row: Row, claims: readonly Claim[]): string[] {
  const keys = new Set<string>();
  if (text(row.path) && isAbsolute(row.path)) keys.add(`path:${resolve(row.path)}`);
  if (text(row.admin_dir) && isAbsolute(row.admin_dir)) keys.add(`admin:${resolve(row.admin_dir)}`);
  if (text(row.branch)) {
    const branch = row.branch.startsWith("refs/heads/") ? row.branch : `refs/heads/${row.branch}`;
    keys.add(`branch:${branch}`);
  }
  if (typeof row.pr === "object" && row.pr !== null && !Array.isArray(row.pr)) {
    const pr = row.pr as Row;
    keys.add(
      `pr:${scalar(pr.forge).toLowerCase()}\0${scalar(pr.repo).toLowerCase()}\0${scalar(pr.id)}\0${scalar(pr.head_sha).toLowerCase()}`,
    );
  }
  for (const claim of claims) {
    if ("path" in claim) keys.add(`path:${claim.path}`);
    else if ("admin_dir" in claim) keys.add(`admin:${claim.admin_dir}`);
    else if ("branch" in claim) keys.add(`branch:${claim.branch}`);
    else
      keys.add(
        `pr:${claim.pr.forge.toLowerCase()}\0${claim.pr.repo.toLowerCase()}\0${String(claim.pr.id)}\0${claim.pr.head_sha.toLowerCase()}`,
      );
  }
  return [...keys];
}

function pushMapList(map: Map<string, string[]>, key: string, value: string): void {
  const list = map.get(key);
  if (list === undefined) map.set(key, [value]);
  else list.push(value);
}

function relevantThreads(
  seeds: readonly string[],
  before: SessionSnapshot,
  after: SessionSnapshot,
): Set<string> {
  const relevant = new Set<string>(seeds);
  const queue = [...seeds];
  const push = (id: string | undefined) => {
    if (id !== undefined && !relevant.has(id)) {
      relevant.add(id);
      queue.push(id);
    }
  };
  const pushShared = (id: string, snapshot: SessionSnapshot) => {
    for (const loc of snapshot.locators.get(id) ?? []) {
      for (const peer of before.byLocator.get(loc) ?? []) push(peer);
      for (const peer of after.byLocator.get(loc) ?? []) push(peer);
    }
  };
  for (let i = 0; i < queue.length; i++) {
    const id = queue[i] ?? "";
    push(before.children.get(id));
    push(after.children.get(id));
    for (const parent of before.parents.get(id) ?? []) push(parent);
    for (const parent of after.parents.get(id) ?? []) push(parent);
    pushShared(id, before);
    pushShared(id, after);
  }
  return relevant;
}

function sessionClaims(snapshot: Row, repo: string): SessionSnapshot {
  if (snapshot.complete !== true || !Array.isArray(snapshot.sessions))
    throw new Error(
      `incomplete sessions export; if the exporter's own lookup timed out, raise it in ${sessionsCommandEnv} (SwarmReady: --lookup-timeout-ms 60000)`,
    );
  const seen = new Set<string>();
  const children = new Map<string, string>();
  const parents = new Map<string, string[]>();
  const locatorsById = new Map<string, string[]>();
  const byLocator = new Map<string, string[]>();
  const rows = snapshot.sessions.map((entry: unknown) => {
    const row = object(entry);
    const { id, state } = row;
    if (!text(id) || !text(state) || seen.has(id)) throw new Error("invalid session");
    seen.add(id);
    if (typeof row.child_thread_id === "string" && row.child_thread_id !== "") {
      children.set(id, row.child_thread_id);
      pushMapList(parents, row.child_thread_id, id);
    }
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
    const rowClaims = sessionLocators(row, id, state, running, repo);
    const keys = rowLocatorKeys(row, rowClaims);
    if (keys.length > 0) {
      locatorsById.set(id, keys);
      for (const key of keys) pushMapList(byLocator, key, id);
    }
    return rowClaims;
  });
  return {
    claims,
    ids: seen,
    rows: new Map(rows.map(({ id, row }) => [id, ownershipRowKey(row)])),
    children,
    parents,
    locators: locatorsById,
    byLocator,
  };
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

function exportSessions(
  dir: string,
  command: string,
  threads: string[],
  binary: string,
  caller: NodeJS.ProcessEnv,
): string {
  const action = `fix ${sessionsCommandEnv} (a JSON argv array) and rerun`;
  let argv: string[];
  try {
    argv = JSON.parse(command) as string[];
    if (!isArgv(argv)) throw new Error();
  } catch {
    throw new Error(action);
  }
  const timeoutMs = exportTimeoutMs(caller);
  const env: NodeJS.ProcessEnv = {};
  for (const key of passed) env[key] = caller[key];
  const [file = "", ...args] = argv;
  const builtIn =
    basename(file) === "swarmready" && args[0] === "worktree" && args[1] === "sessions";
  const result = runBounded(
    builtIn ? binary : file,
    [...args, "--repo-dir", dir, ...threads.flatMap((id) => ["--thread-id", id]), "--json"],
    {
      cwd: dir,
      env,
      timeoutMs,
      maxBytes: 8 * 1024 * 1024,
    },
  );
  if (result.errorCode === "ETIMEDOUT")
    throw new Error(
      `exporter timed out after ${String(timeoutMs)} ms; raise ${timeoutEnv} and rerun`,
    );
  if (result.status !== 0 || result.errorCode !== undefined)
    throw new Error(`exporter failed; ${action}`);
  if (result.stdout.includes("\ufffd")) throw new Error(`unreadable exporter output; ${action}`);
  return result.stdout;
}

function readSessions(
  dir: string,
  file: string | undefined,
  command: string,
  threads: string[],
  binary: string,
  env: NodeJS.ProcessEnv,
): Row {
  const json =
    file === undefined
      ? exportSessions(dir, command, threads, binary, env)
      : new TextDecoder("utf-8", { fatal: true }).decode(bytes(file));
  const snapshot = object(JSON.parse(json));
  if (snapshot.ok === undefined && snapshot.data === undefined) return snapshot;
  if (snapshot.schema !== 1 || snapshot.ok !== true) throw new Error("invalid sessions envelope");
  return object(snapshot.data);
}

function checkContract(dir: string, binary: string, env: NodeJS.ProcessEnv): void {
  const action = "point AO_SWARMREADY_BIN at a released swarmready with ownership v1, then rerun";
  const result = runBounded(binary, ["worktree", "contract", "--json"], {
    cwd: dir,
    env,
    timeoutMs: 5000,
    maxBytes: 1024 * 1024,
  });
  if (result.errorCode !== undefined || result.status !== 0)
    throw new Error(
      `contract command failed (${result.errorCode ?? String(result.status)}); ${action}`,
    );
  try {
    const envelope = object(JSON.parse(result.stdout));
    const { schema, closedRoot, checkoutPin, unclaimed } = object(object(envelope.data).ownership);
    if (
      envelope.ok === true &&
      envelope.schema === 1 &&
      schema === 1 &&
      closedRoot === true &&
      checkoutPin === true &&
      Array.isArray(unclaimed) &&
      unclaimed.includes("clear") &&
      unclaimed.includes("unknown")
    )
      return;
  } catch {
    // Untrusted contract output is not included in diagnostics.
  }
  throw new Error(`invalid ownership v1 contract response; ${action}`);
}

async function emit(dir: string, sessions: string | undefined, env: NodeJS.ProcessEnv) {
  const repo = repository(dir);
  if (!text(repo)) throw new Error("invalid repository");
  let binary: string;
  try {
    const located = requireVerified(await locateSwarmready({ mode: "manual", env }), "manual");
    if (!located.ok) throw new Error(located.message);
    binary = located.path;
    checkContract(dir, binary, env);
  } catch (error) {
    process.stderr.write(`ownership: swarmready-contract: ${reason(error)}\n`);
    writeSnapshot(repo, Date.now(), [{ id: "swarmready-contract", status: "failed" }], [], env);
    return;
  }
  let observed = Date.now();
  const claims: Claim[] = [];
  const sources: { id: OwnershipSource; status: "ok" | "failed" }[] = [];
  const collect = (id: OwnershipSource, read: () => Claim[]) => {
    try {
      claims.push(...read());
      sources.push({ id, status: "ok" });
    } catch (error) {
      sources.push({ id, status: "failed" });
      const message = error instanceof Error ? error.message : String(error);
      for (const line of message.split("\n")) {
        process.stderr.write(
          line.startsWith(`ownership: ${id}: `) ? `${line}\n` : `ownership: ${id}: ${line}\n`,
        );
      }
    }
  };
  const { file, config } = ownershipAssets();
  const command = env[sessionsCommandEnv];
  const hasSessions = sessions !== undefined || command !== undefined;
  if (!hasSessions) process.stderr.write(`ownership: ${missingSessionsAction}\n`);
  let failure: unknown;
  const read = (threads: string[]) => {
    try {
      const snapshot = readSessions(dir, sessions, command ?? "", threads, binary, env);
      const readAt = Date.now();
      const at = Date.parse(text(snapshot.observed_at) ? snapshot.observed_at : "");
      if (
        snapshot.repo !== repo ||
        !(at <= readAt) ||
        new Date(at).toISOString() !== snapshot.observed_at ||
        (threads.length > 0 && at < observed)
      )
        throw new Error("invalid sessions observation");
      observed = at;
      if (readAt >= at + lifetime) throw new Error("stale sessions export");
      return sessionClaims(snapshot, repo);
    } catch (error) {
      failure = error;
      return undefined;
    }
  };
  let live = hasSessions ? read([]) : undefined;
  const request = new Set<string>();
  const host = {
    mentions: checkoutMentions(dir, repo),
    ids: live?.ids,
    named: new Set<string>(),
    orphanThreads: new Map<string, OrphanThreadDiagnostic[]>(),
    ...(live !== undefined && sessions === undefined ? { request } : {}),
  };
  collect("plans", () => {
    const plans = planClaims(file, repo, config, host);
    if (request.size === 0) return plans;
    // Ask for every named thread: one the first export listed can leave its scope here.
    const threads = [...new Set([...request, ...host.named])].sort();
    if (threads.some((id) => !text(id) || id.startsWith("--")))
      throw new Error("fix invalid plan thread IDs");
    // The expanded export replaces the first one. Never combine conflicting
    // observations or lose a repo-local claim while resolving another thread.
    let before = live;
    const reread = (ids: string[]) => {
      const next = read(ids);
      if (next === undefined) {
        const orphanErrors = threads.flatMap((id) =>
          (host.orphanThreads.get(id) ?? []).map((entry) => entry.unverified),
        );
        if (orphanErrors.length > 0) {
          const base = failure instanceof Error ? failure.message : String(failure);
          failure = new Error([base, ...orphanErrors].join("\n"));
        }
        live = undefined;
        throw failure;
      }
      return next;
    };
    const changed = (after: SessionSnapshot) => {
      if (before === undefined) return false;
      for (const id of relevantThreads(threads, before, after)) {
        if (before.ids.has(id) && before.rows.get(id) !== after.rows.get(id)) return true;
      }
      return false;
    };
    live = reread(threads);
    if (changed(live)) {
      // Threads move on a busy host, so take the pair of exports once more.
      before = reread([]);
      live = reread(threads);
      if (changed(live)) {
        const latestIds = live.ids;
        const orphanErrors = threads
          .filter((id) => before?.rows.get(id) !== live?.rows.get(id) || !latestIds.has(id))
          .flatMap((id) =>
            (host.orphanThreads.get(id) ?? []).map((entry) =>
              latestIds.has(id) ? entry.changed : entry.missing,
            ),
          );
        failure = new Error(
          ["sessions changed during thread lookup; retry ownership", ...orphanErrors].join("\n"),
        );
        live = undefined;
        throw failure;
      }
    }
    const listed = live.ids;
    const missing = threads.filter((id) => !listed.has(id));
    if (missing.length > 0) {
      const ordinary = missing.filter((id) => !host.orphanThreads.has(id));
      const orphanErrors = missing.flatMap((id) =>
        (host.orphanThreads.get(id) ?? []).map((entry) => entry.missing),
      );
      if (orphanErrors.length > 0) {
        const parts = [
          ...(ordinary.length > 0
            ? [`fix missing plan threads in sessions export: ${ordinary.join(", ")}`]
            : []),
          ...orphanErrors,
        ];
        throw new Error(parts.join("\n"));
      }
      throw new Error("fix missing plan threads in sessions export: " + missing.join(", "));
    }
    return plans;
  });
  collect("ledger", () => ledgerClaims(file, repo, config));
  if (hasSessions)
    collect("sessions", () => {
      if (live === undefined) throw failure;
      return live.claims;
    });
  writeSnapshot(repo, observed, sources, claims, env);
}

function writeSnapshot(
  repo: string,
  observed: number,
  sources: { id: OwnershipSource; status: "ok" | "failed" }[],
  claims: Claim[],
  env: NodeJS.ProcessEnv,
): void {
  const failures = sources.filter(({ status }) => status === "failed").map(({ id }) => id);
  recordOwnershipStatus(env, failures);
  process.stdout.write(
    JSON.stringify({
      repo,
      observed_at: new Date(observed).toISOString(),
      valid_until: new Date(observed + lifetime).toISOString(),
      unclaimed: "unknown",
      complete: failures.length === 0,
      sources,
      claims,
    }) + "\n",
  );
}
export async function runOwnership(args: string[]): Promise<number> {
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
Plans and ledger are read alongside assets. An active plan item without a Branch or path needs a valid export listing all its threads; one that names no thread only keeps unclaimed checkouts protected. An unclaimed checkout stays unknown even when all sources are idle. Sessions require a complete, repository-scoped export less than 15 minutes old.
Use --sessions-file PATH to preview a saved export. For retirement, set ${sessionsCommandEnv} to a JSON argv array that produces a fresh observation on each call. The exporter receives --repo-dir DIR --json and repeats with --thread-id ID for each missing plan thread. Each call is stopped after ${timeoutEnv} milliseconds (default 60000). For T3 Code, set the SwarmReady lookup limit in the command:
${t3SessionsSetup}
For another harness, set ${sessionsCommandEnv} to its own exporter argv in the format above.
Sessions export (plain JSON or in data of a successful SwarmReady v1 envelope): {repo, complete, observed_at, sessions: [{id, state, settled?, resumable?, retry?, run?, pendingBackgroundTasks?, checkout?: "none", path?, admin_dir?, branch?, pr?}]}.
`);
      return 0;
    }
    if (!text(values["repo-dir"]) || values.json !== true) throw new Error("missing arguments");
    await emit(resolve(values["repo-dir"]), values["sessions-file"], process.env);
    return 0;
  } catch (error) {
    process.stderr.write(
      `ownership: ${reason(error)}\n` +
        usage +
        "\nAction: supply a readable Git checkout and retry.\n",
    );
    return 2;
  }
}
