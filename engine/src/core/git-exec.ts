// The one place ported commands run git: an argv array (never a shell), a scrubbed
// non-interactive environment, a timeout, and captured exit status and output.
// Result codes follow _run_git in skills/agent-orchestration/scripts/orch_core.py.

/**
 * Default per-command timeout; override with `GitOptions.timeoutMs`. As in `_run_git`, a value
 * <= 0 fails with 124 before spawning, and a non-finite value (Infinity, NaN) means no timeout.
 */
export const GIT_TIMEOUT_MS = 60_000;
/**
 * Default `GIT_*` variables kept from the caller; every other `GIT_*` variable (such as a
 * hook's GIT_INDEX_FILE or GIT_PREFIX) is dropped. A trailing `*` keeps a prefix.
 * Override with `GitOptions.keepEnv`.
 */
export const GIT_KEEP_ENV: readonly string[] = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_CONFIG_*",
  "GIT_CEILING_DIRECTORIES",
  "GIT_NO_LAZY_FETCH",
  "GIT_SSH",
  "GIT_SSH_COMMAND",
  "GIT_SSH_VARIANT",
  "GIT_ALLOW_PROTOCOL",
];
/**
 * `GIT_*` variables that alter repository topology, configuration loading, refs, objects,
 * pathspecs, index, or attributes. Benign harness/shell variables (`GIT_EDITOR`, `GIT_PAGER`,
 * `GIT_OPTIONAL_LOCKS`, `GIT_AUTHOR_*`, etc.) are excluded.
 */
const GIT_STATE_ENV = new Set([
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_IMPLICIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_CEILING_DIRECTORIES",
  "GIT_DISCOVERY_ACROSS_FILESYSTEM",
  "GIT_NAMESPACE",
  "GIT_CONFIG",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_COUNT",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_SYSTEM",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_GRAFT_FILE",
  "GIT_SHALLOW_FILE",
  "GIT_REPLACE_REF_BASE",
  "GIT_NO_REPLACE_OBJECTS",
  "GIT_QUARANTINE_PATH",
  "GIT_EXEC_PATH",
  "GIT_INDEX_FILE",
  "GIT_LITERAL_PATHSPECS",
  "GIT_GLOB_PATHSPECS",
  "GIT_NOGLOB_PATHSPECS",
  "GIT_ICASE_PATHSPECS",
  "GIT_ATTR_NOSYSTEM",
]);

export const isGitStateEnv = (name: string): boolean =>
  GIT_STATE_ENV.has(name) ||
  name.startsWith("GIT_CONFIG_KEY_") ||
  name.startsWith("GIT_CONFIG_VALUE_");

/** True only when `env` sets a Git state variable that `gitEnv(env, keep)` drops. */
export function hasDroppedGitStateEnv(
  env: Readonly<Record<string, string | undefined>>,
  keep: readonly string[] = GIT_KEEP_ENV,
): boolean {
  const kept = gitEnv(env, keep);
  return Object.entries(env).some(
    ([name, value]) => value !== undefined && isGitStateEnv(name) && !(name in kept),
  );
}
/**
 * Always set, so git never prompts, runs an askpass helper (GIT_ASKPASS, core.askPass or
 * SSH_ASKPASS), opens an editor or starts a pager. Callers cannot override these.
 */
export const GIT_NONINTERACTIVE_ENV: Readonly<Record<string, string>> = {
  GIT_TERMINAL_PROMPT: "0",
  GIT_ASKPASS: "",
  SSH_ASKPASS: "",
  SSH_ASKPASS_REQUIRE: "never",
  GCM_INTERACTIVE: "never",
  GIT_EDITOR: ":",
  GIT_SEQUENCE_EDITOR: ":",
  GIT_MERGE_AUTOEDIT: "no",
  GIT_PAGER: "cat",
  PAGER: "cat",
};
export const GIT_TIMEOUT_CODE = 124;
export const GIT_SPAWN_CODE = 127;

export interface ExecRequest {
  file: string;
  args: readonly string[];
  cwd: string;
  env: Readonly<Record<string, string>>;
  /** Whole milliseconds; `undefined` means no timeout. */
  timeoutMs: number | undefined;
  /** Written to stdin, which is then closed. */
  input: Uint8Array;
}
/** `status` is the exit code, or the negated signal number when a signal ended the process. */
export type ExecOutcome =
  | { kind: "exit"; status: number; stdout: Uint8Array; stderr: Uint8Array }
  | { kind: "timeout" }
  | { kind: "error"; message: string };
/** Runs `file` with `args` directly (no shell) and never throws. */
export type Exec = (request: ExecRequest) => ExecOutcome;

export interface GitOptions {
  cwd: string;
  env: Readonly<Record<string, string | undefined>>;
  timeoutMs?: number;
  keepEnv?: readonly string[];
  input?: Uint8Array;
}
export interface GitResult {
  code: number;
  stdoutBytes: Uint8Array;
  stdout: string;
  stderr: string;
  /** Python `_run_git` text: stdout on success, stdout + stderr otherwise, or the failure reason. */
  text: string;
}

const textDecoder = new TextDecoder("utf-8", { ignoreBOM: true });
const empty = new Uint8Array();

/** UTF-8 with replacement and universal newlines, keeping a BOM, like Python text-mode pipes. */
export function decodeOutput(bytes: Uint8Array): string {
  return textDecoder.decode(bytes).replaceAll("\r\n", "\n").replaceAll("\r", "\n");
}

export function gitEnv(
  env: Readonly<Record<string, string | undefined>>,
  keep: readonly string[] = GIT_KEEP_ENV,
): Record<string, string> {
  const kept = (name: string) =>
    keep.some((entry) =>
      entry.endsWith("*") ? name.startsWith(entry.slice(0, -1)) : name === entry,
    );
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (value !== undefined && (!name.startsWith("GIT_") || kept(name))) result[name] = value;
  }
  return { ...result, ...GIT_NONINTERACTIVE_ENV };
}

const failure = (code: number, text: string): GitResult => ({
  code,
  stdoutBytes: empty,
  stdout: "",
  stderr: "",
  text,
});

export function runGit(exec: Exec, args: readonly string[], options: GitOptions): GitResult {
  const timeoutMs = options.timeoutMs ?? GIT_TIMEOUT_MS;
  if (timeoutMs <= 0) return failure(GIT_TIMEOUT_CODE, "git timed out");
  const env = gitEnv(options.env, options.keepEnv);
  const texts = [...args, options.cwd, ...Object.keys(env), ...Object.values(env)];
  if (texts.some((text) => text.includes("\0")))
    return failure(GIT_SPAWN_CODE, "embedded null byte");
  const outcome = exec({
    file: "git",
    args,
    cwd: options.cwd,
    env,
    timeoutMs: Number.isFinite(timeoutMs) ? Math.ceil(timeoutMs) : undefined,
    input: options.input ?? empty,
  });
  if (outcome.kind === "timeout") return failure(GIT_TIMEOUT_CODE, "git timed out");
  if (outcome.kind === "error") return failure(GIT_SPAWN_CODE, outcome.message);
  const stdout = decodeOutput(outcome.stdout);
  const stderr = decodeOutput(outcome.stderr);
  const text = outcome.status === 0 ? stdout : stdout + stderr;
  return { code: outcome.status, stdoutBytes: outcome.stdout, stdout, stderr, text };
}
