import { runBounded } from "../../host/discovery-process.ts";
import { isArgv } from "../../supervision/adapter-command.ts";
import { bytes, object, type Row } from "./ownership-source.ts";

export const sessionsCommandEnv = "AO_WORKTREES_SESSIONS_COMMAND";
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

export function readSessions(dir: string, file: string | undefined, command: string): Row {
  const json =
    file === undefined
      ? exportSessions(dir, command)
      : new TextDecoder("utf-8", { fatal: true }).decode(bytes(file));
  return object(JSON.parse(json));
}
