import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { TestContext } from "node:test";

export type Snapshot = {
  repo: string;
  complete: boolean;
  unclaimed: "clear" | "unknown";
  valid_until: string;
  observed_at: string;
  sources: { id: string; status: string }[];
  claims: object[];
};

type Fixture = {
  root: string;
  repo: string;
  plans: string;
  ledger: string;
  sessions: string;
  env: NodeJS.ProcessEnv & { AGENT_ORCHESTRATION_ASSETS: string };
  git: (...args: string[]) => string;
  orch: (...args: string[]) => string;
  exportSessions: (rows: object[], overrides?: object) => void;
};
export function fixture(t: TestContext): Fixture {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "orch-ownership-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  const plans = join(root, "plans");
  const ledger = join(root, "ledger.jsonl");
  const sessions = join(root, "sessions.json");
  const env = {
    HOME: root,
    XDG_CONFIG_HOME: join(root, "config"),
    XDG_STATE_HOME: join(root, "state"),
    AO_ENGINE: "node",
    AO_SWARMREADY_BIN: resolve(
      import.meta.dirname,
      "../../../node_modules/@swarm-ax/swarmready-tools/bin/swarmready",
    ),
    PATH: dirname(process.execPath) + ":" + (process.env.PATH ?? ""),
    AGENT_ORCHESTRATION_ASSETS: join(root, "assets.yaml"),
    GIT_CONFIG_NOSYSTEM: "1",
  };
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: repo, env, encoding: "utf8", stdio: "pipe" }).trim();
  mkdirSync(repo);
  mkdirSync(plans);
  git("init", "-b", "main");
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.test",
    "commit",
    "--allow-empty",
    "-m",
    "init",
  );
  writeFileSync(ledger, "");
  const exportSessions = (rows: object[], overrides: object = {}) =>
    writeFileSync(
      sessions,
      JSON.stringify({
        repo,
        observed_at: new Date().toISOString(),
        complete: true,
        sessions: rows,
        ...overrides,
      }),
    );
  const orch = (...args: string[]) =>
    execFileSync(
      resolve(import.meta.dirname, "../../../../bin/orch"),
      ["worktrees", "ownership", "--repo-dir", repo, "--json", ...args],
      { env, encoding: "utf8", stdio: "pipe" },
    );
  return { root, repo, plans, ledger, sessions, env, git, orch, exportSessions };
}
