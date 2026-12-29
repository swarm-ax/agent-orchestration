// Pure payload formatting, ledger row building, CLI output formatting, and atomic private file
// writing for `orch launch` (parity with `orch_dispatch_launch.py` and `orch_launch_reporting.py`).
import {
  accessSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

import { removeMarkedFile, writeAtomic } from "../commands/board/snapshot.ts";
import { pythonRegex } from "../parity/regex.ts";
import { pyStrip, shellQuote } from "./pycompat.ts";
/** @public Shared with upcoming LN-5 compiled launch and tests. */
export const PLAIN_PAYLOAD_MARKER = "<!-- orch.py launch payload -->";
const SPEC_EXTENSIONS = [".launch.yaml", ".launch.yml", ".yaml", ".yml"] as const;
const MAX_LINE_LENGTH = 350;
const PATH_REF_RE = pythonRegex(String.raw`^(?:[/~\\]|\.\.?/|[A-Za-z]:)`);
const NON_REF_RE = pythonRegex(String.raw`[^A-Za-z0-9._#:-]+`, "g");
const TRIM_DASH_RE = pythonRegex(String.raw`^-+|-+$`, "g");
const ITEM_RE = pythonRegex(String.raw`^[A-Za-z0-9][A-Za-z0-9_.:-]*\Z`);
export type LaunchWorkspace = {
  strategy: "root" | "worktree" | "existing_worktree";
  base?: string;
  branch?: string;
  worktreePath?: string;
};
export type T3WorkspaceStrategy =
  | { type: "root" }
  | { type: "worktree"; baseRef: string; startFromOrigin: boolean; branch?: string }
  | { type: "existing_worktree"; worktreePath: string };
export type LaunchPayload = {
  title: string;
  message: string;
  modelSelection: {
    instanceId: string;
    model: string;
    options: readonly { id: string; value: string | boolean }[];
  };
  workspaceStrategy: T3WorkspaceStrategy;
  clientRequestId: string;
  codexHome?: string;
  harness?: "codex";
  cwd?: string;
  argv?: readonly string[];
  command?: string;
};
export type LaunchCliOutput = { stdout: string[]; stderr: string[] };
/** @public Shared with upcoming LN-5 compiled launch and tests. */
export type PrivateWriteResult =
  | { ok: true; path: string }
  | { ok: false; error: string; code?: string };
function pyJsonDumps(value: unknown, indent?: number): string {
  const raw = JSON.stringify(value, null, indent);
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    out += code >= 0x7f ? `\\u${code.toString(16).padStart(4, "0")}` : raw[i];
  }
  return out;
}
const pyAbsPath = (p: string): string =>
  p.startsWith("//") && !p.startsWith("///") ? "/" + resolve(p) : resolve(p);
function pyExpandAbs(p: string): string {
  const home = process.env.HOME;
  if (hasText(home) && (p === "~" || p.startsWith("~/"))) {
    return pyAbsPath(p === "~" ? home : home + p.slice(1));
  }
  return pyAbsPath(p);
}
const cpLen = (text: string): number => Array.from(text).length;
function cleanRef(ref: string): string {
  let label = pyStrip(ref);
  if (PATH_REF_RE.test(label)) {
    while (label.endsWith("/") || label.endsWith("\\")) label = label.slice(0, -1);
    label = basename(label);
  }
  return label.replace(NON_REF_RE, "-").replace(TRIM_DASH_RE, "").slice(0, 64) || "item";
}
const isExactShorthand = (ref: string): boolean =>
  ref.startsWith("#") && ITEM_RE.test(ref.slice(1)) && cleanRef(ref) === ref;
export function safeRealPath(path: string): string {
  let cur = resolve(path);
  const tail: string[] = [];
  for (;;) {
    try {
      return tail.length > 0 ? join(realpathSync(cur), ...tail.reverse()) : realpathSync(cur);
    } catch {
      const parent = dirname(cur);
      if (parent === cur) return resolve(path);
      tail.push(basename(cur));
      cur = parent;
    }
  }
}
const isJsonHarness = (h: string | null | undefined): boolean =>
  h === undefined || h === null || h === "t3" || h === "codex";
export function defaultPayloadPath(specPath: string, harness?: string | null): string {
  const base = pyAbsPath(specPath);
  const ext = SPEC_EXTENSIONS.find((c) => base.endsWith(c));
  return (
    (ext === undefined ? base : base.slice(0, -ext.length)) +
    (isJsonHarness(harness) ? ".payload.json" : ".payload.txt")
  );
}
export function t3WorkspaceStrategy(ws: LaunchWorkspace): T3WorkspaceStrategy {
  if (ws.strategy === "worktree" && ws.base !== undefined) {
    return {
      type: "worktree",
      baseRef: ws.base,
      startFromOrigin: ws.base.includes("/"),
      ...(hasText(ws.branch) ? { branch: ws.branch } : {}),
    };
  }
  return ws.strategy === "existing_worktree" && ws.worktreePath !== undefined
    ? { type: "existing_worktree", worktreePath: ws.worktreePath }
    : { type: "root" };
}
/** @public Shared with upcoming LN-5 compiled launch and tests. */
export const renderPayloadJson = (payload: LaunchPayload): string => pyJsonDumps(payload, 2) + "\n";
/** @public Shared with upcoming LN-5 compiled launch and tests. */
export const renderPayloadText = (message: string): string =>
  message.startsWith(`${PLAIN_PAYLOAD_MARKER}\n`) ? message : `${PLAIN_PAYLOAD_MARKER}\n${message}`;
export const renderLaunchPayload = (payload: LaunchPayload, plain: boolean): string =>
  plain ? renderPayloadText(payload.message) : renderPayloadJson(payload);
const hasText = (v: string | null | undefined): v is string =>
  v !== undefined && v !== null && v !== "";
export function formatCodexCommand(input: {
  workdir: string;
  modelId: string;
  effort: string;
  serviceTier: string;
  prompt: string;
  profile?: string | null;
  resume?: string | null;
  codexHome?: string | null;
}): { argv: string[]; codexHome?: string; command: string } {
  const argv = ["codex", "exec"];
  if (hasText(input.profile)) argv.push("--profile", input.profile);
  argv.push(...(hasText(input.resume) ? ["resume"] : ["-C", input.workdir]));
  argv.push(
    "--json",
    "--model",
    input.modelId,
    "-c",
    `model_reasoning_effort=${pyJsonDumps(input.effort)}`,
    "-c",
    `service_tier=${pyJsonDumps(input.serviceTier)}`,
    "--",
  );
  if (hasText(input.resume)) argv.push(input.resume);
  argv.push(input.prompt);
  const codexHome = hasText(input.codexHome) ? pyExpandAbs(input.codexHome) : undefined;
  const env = codexHome !== undefined ? ["env", `CODEX_HOME=${codexHome}`] : [];
  const command = `cd ${shellQuote(input.workdir)} && ${[...env, ...argv].map(shellQuote).join(" ")} < /dev/null`;
  return codexHome === undefined ? { argv, command } : { argv, codexHome, command };
}
/** @public Shared with upcoming LN-5 compiled launch and tests. */
export function buildSelectReceiptRow(i: {
  ts: string;
  repo: string;
  ref: string;
  runId: string;
  role: "implementer" | "reviewer" | "orchestrator";
  complexity: string;
  risk: string;
  rubric: Readonly<Record<string, number>>;
  rung: string;
  serviceTier: string;
  candidates: readonly string[];
  providerInstance: string;
  scoreBreakdown: Readonly<Record<string, unknown>>;
  provisional: boolean;
  briefSha?: string;
  paths?: readonly string[];
  taskShape?: Readonly<Record<string, unknown>>;
  quotaReasonMask?: number;
  surfaceRule?: string;
}): Record<string, unknown> {
  const { ts, repo, ref, runId, role, complexity, risk, rubric, rung, serviceTier } = i;
  const { candidates, providerInstance, scoreBreakdown, provisional } = i;
  const row: Record<string, unknown> = {
    event: "select-receipt",
    ts,
    repo,
    ref: cleanRef(ref),
    run_id: runId,
    role,
    complexity,
    risk,
    rubric,
    rung,
    service_tier: serviceTier,
    candidates: [...candidates],
    provider_instance: providerInstance,
    score_breakdown: scoreBreakdown,
    provisional,
  };
  if (isExactShorthand(ref)) row.exact_shorthand = true;
  if (i.taskShape !== undefined) row.task_shape = i.taskShape;
  if (i.quotaReasonMask !== undefined) row.quota_reason_mask = i.quotaReasonMask;
  if (i.surfaceRule !== undefined) row.surface_rule = i.surfaceRule;
  if (i.briefSha !== undefined) row.brief_sha = i.briefSha;
  if (i.paths !== undefined) row.paths = [...i.paths];
  return row;
}
/** @public Shared with upcoming LN-5 compiled launch and tests. */
export const renderSelectLedgerLine = (row: Record<string, unknown>): string =>
  pyJsonDumps(row) + "\n";
type ReportCommon = {
  roleHeading: string;
  isCodex: boolean;
  reviewerLines?: readonly string[];
  reviewerActionSuffix?: string;
  preNotes?: readonly string[];
  notes?: readonly string[];
};
type LaunchReportInput = ReportCommon & {
  role: "implementer" | "reviewer" | "orchestrator";
  provider: string;
  modelId: string;
  effort: string;
  serviceTier: string;
  complexity: string;
  risk: string;
  rubricStr: string;
  ref: string;
  repoBase: string;
  outPath: string;
  harness: string;
  sameRungs?: readonly string[];
  switchRung?: string | null;
  phaseRef?: string | null;
  assetsPath?: string | null;
  defaultAssetsPath?: string | null;
  detailLines?: readonly string[];
};
function formatLogLine(
  input: LaunchReportInput,
  reqStr: string,
): { notes: string[]; line: string } {
  const optional: [string, string][] = [
    ["--event", "select"],
    ["--surface", "conversation"],
    ["--repo", shellQuote(input.repoBase)],
  ];
  if (
    hasText(input.phaseRef) &&
    hasText(input.assetsPath) &&
    hasText(input.defaultAssetsPath) &&
    safeRealPath(input.assetsPath) !== safeRealPath(input.defaultAssetsPath)
  ) {
    optional.unshift(["--assets", shellQuote(pyExpandAbs(input.assetsPath))]);
  }
  const tier = input.serviceTier !== "default" ? ` --service-tier ${input.serviceTier}` : "";
  const req = `--role ${input.role} --complexity ${input.complexity} --risk ${input.risk} --provider ${input.provider} --model ${input.modelId} --effort ${input.effort}${tier} --rubric ${input.rubricStr} --requested ${reqStr} --ref ${input.ref}`;
  const dropped: [string, string][] = [];
  let line = "";
  for (let step = optional.length; step >= 0; step--) {
    line = "log: orch.py log " + optional.map(([k, v]) => `${k} ${v} `).join("") + req;
    if (cpLen(line) <= MAX_LINE_LENGTH || optional.length === 0) break;
    const removed = optional.shift();
    if (removed) dropped.push(removed);
  }
  const lost = dropped.filter(([k]) => k !== "--event").map(([k, v]) => `${k} ${v}`);
  const notes = lost.length
    ? [`note: the log: line omits ${lost.join(", ")} to fit; add them when you run it`]
    : [];
  return { notes, line };
}
export const formatLaunchOutput = (input: LaunchReportInput): LaunchCliOutput => {
  const reqStr = `${input.provider}:${input.modelId}@${input.effort}`;
  const head = [input.roleHeading, `requested: ${reqStr} (service_tier=${input.serviceTier})`];
  const mid =
    input.role === "orchestrator"
      ? [
          `ladder: ${(input.sameRungs ?? []).join(" -> ")}${hasText(input.switchRung) ? ` ; provider switch: ${input.switchRung}` : ""}`,
        ]
      : input.role === "reviewer"
        ? (input.reviewerLines ?? [])
        : [];
  const log = formatLogLine(input, reqStr);
  const verify =
    "run dispatch-check with the launch observation and requested selection" +
    (input.reviewerActionSuffix ?? "");
  const jsonAct = `call t3_thread_launch with the JSON in ${input.outPath}; then ${verify}`;
  const act = input.isCodex
    ? `run command from the payload, record thread.started.thread_id, then ${verify}`
    : !isJsonHarness(input.harness)
      ? `send the text payload using the selected harness; then ${verify}`
      : cpLen(`action: ${jsonAct}`) > MAX_LINE_LENGTH
        ? `call t3_thread_launch with the JSON in the payload: path above; then ${verify}`
        : jsonAct;
  return {
    stdout: [
      ...head,
      ...mid,
      ...(input.detailLines ?? []),
      ...(input.preNotes ?? []),
      ...(input.notes ?? []),
      `payload: ${input.outPath}`,
      ...log.notes,
      log.line,
      `action: ${act}`,
    ],
    stderr: [],
  };
};
type CompiledReportInput = ReportCommon & {
  requested: string;
  outPath?: string | null;
  plain: boolean;
  printBrief?: boolean;
  selectionId?: string | null;
  verifyCommand?: string | null;
};
/** @public Shared with upcoming LN-5 compiled launch and tests. */
export function formatCompiledLaunchOutput(input: CompiledReportInput): LaunchCliOutput {
  const stdout = [
    input.roleHeading,
    ...(input.reviewerLines ?? []),
    `requested: ${input.requested}`,
    ...(hasText(input.outPath) ? [`payload: ${input.outPath}`] : []),
    ...(input.preNotes ?? []),
    ...(input.notes ?? []),
    ...(hasText(input.selectionId) ? [`selection: ${input.selectionId}`] : []),
  ];
  const tail = input.reviewerActionSuffix ?? "";
  if (input.printBrief === true)
    return {
      stdout: [
        ...stdout,
        `action: run launch without --print-brief to write a dispatch payload and record its selection${tail}`,
      ],
      stderr: [],
    };
  const invocation = input.plain
    ? "send the text payload using the selected harness"
    : input.isCodex
      ? "run command from the payload, record thread.started.thread_id"
      : "call t3_thread_launch with the payload";
  return {
    stdout: [
      ...stdout,
      `action: ${invocation}; then run ${input.verifyCommand ?? "dispatch-check with the requested selection"}${hasText(input.selectionId) ? "" : " with the launch observation"}${tail}`,
    ],
    stderr: [],
  };
}
/** @public Shared with upcoming LN-5 compiled launch and tests. */
export const formatPrepareOutput = (input: CompiledReportInput): LaunchCliOutput =>
  formatCompiledLaunchOutput(input);
function isLaunchPayloadText(text: string): boolean {
  const nl = text.indexOf("\n");
  const first = nl < 0 ? text : text.slice(0, nl);
  if ((first.endsWith("\r") ? first.slice(0, -1) : first) === PLAIN_PAYLOAD_MARKER) return true;
  try {
    const parsed: unknown = JSON.parse(text);
    return (
      typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed) &&
      "modelSelection" in parsed &&
      "clientRequestId" in parsed
    );
  } catch {
    return false;
  }
}

/** @public Shared with upcoming LN-5 compiled launch and tests. */
export function isLaunchPayloadFile(path: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    if (!fstatSync(fd).isFile()) return false;
    return isLaunchPayloadText(readFileSync(fd, "utf8"));
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
const fsErr = (error: unknown): PrivateWriteResult => {
  const e = error as NodeJS.ErrnoException;
  return { ok: false, error: e.message, ...(e.code === undefined ? {} : { code: e.code }) };
};
function checkPathSymlinks(target: string): PrivateWriteResult | undefined {
  for (let cur = target; ;) {
    try {
      if (lstatSync(cur).isSymbolicLink())
        return { ok: false, error: `refusing to overwrite symlink at ${cur}`, code: "ELOOP" };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return fsErr(error);
    }
    const parent = dirname(cur);
    if (parent === cur) return undefined;
    cur = parent;
  }
}
/** Remove stale generated payloads for an invalid spec, matching Python `_cleanup_launch_outputs`. */
export function cleanupStaleLaunchPayloads(specAbs: string, cliHarness?: string): string[] {
  const notes: string[] = [];
  const modes = cliHarness !== undefined && cliHarness !== "" ? [cliHarness] : ["t3", "text"];
  for (const mode of modes) {
    const outPath = defaultPayloadPath(specAbs, mode);
    let fd: number | undefined;
    try {
      fd = openSync(outPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const st = fstatSync(fd);
      if (!st.isFile() || !isLaunchPayloadText(readFileSync(fd, "utf8"))) continue;
      const cur = lstatSync(outPath);
      if (cur.isSymbolicLink() || cur.dev !== st.dev || cur.ino !== st.ino) continue;
      if (removeMarkedFile(outPath)) notes.push(`note: removed stale payload ${outPath}`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ELOOP" && isLaunchPayloadFile(outPath)) {
        notes.push(
          `warning: stale payload at ${outPath} is a symlink; remove or replace it before dispatch`,
        );
      }
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }
  return notes;
}

/** Format `dispatch-check` command preserving explicit `--ledger`, matching Python `_orch_command`. */
export function formatDispatchCheckCommand(
  ref: string,
  selectionId: string,
  harness: string,
  explicitLedger?: string,
): string {
  const parts = [
    "orch.py",
    "dispatch-check",
    `--ref=${ref}`,
    `--selection=${selectionId}`,
    ...(explicitLedger === undefined ? [] : ["--ledger", explicitLedger]),
  ];
  return `${parts.map(shellQuote).join(" ")} --harness ${shellQuote(harness)} --observed "$DISPATCH_OBSERVATION"`;
}

/** Validate payload destination before touching the ledger or creating lock files. */
export function validatePayloadTarget(outPath: string): void {
  try {
    const st = lstatSync(outPath);
    if (st.isSymbolicLink()) throw new Error(`refusing to overwrite symlink at ${outPath}`);
    if (st.isDirectory()) throw new Error(`payload path is a directory: ${outPath}`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  let dir = dirname(outPath);
  for (;;) {
    try {
      if (!lstatSync(dir).isDirectory()) throw new Error(`parent path is not a directory: ${dir}`);
      accessSync(dir, constants.W_OK | constants.X_OK);
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const parent = dirname(dir);
      if (parent === dir) return;
      dir = parent;
    }
  }
}

/** Write a launch payload atomically, preserving existing file mode (new files use 0o666 & ~umask). */
export function writeLaunchPayloadFile(outPath: string, content: string): void {
  mkdirSync(dirname(outPath), { recursive: true });
  let existingMode: number | undefined;
  try {
    const st = lstatSync(outPath);
    if (st.isSymbolicLink()) throw new Error(`refusing to overwrite symlink at ${outPath}`);
    existingMode = st.mode & 0o777;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (!writeAtomic(outPath, content, existingMode ?? 0o666, existingMode !== undefined)) {
    throw new Error(`cannot write payload to ${outPath}`);
  }
}

/** @public Shared with upcoming LN-5 compiled launch and tests. */
export function writePrivatePayload(outPath: string, content: string): PrivateWriteResult {
  if (outPath === "" || outPath.includes("\0"))
    return { ok: false, error: "payload path must be a non-empty path without NUL bytes" };
  const target = resolve(outPath);
  const bad = checkPathSymlinks(target);
  if (bad !== undefined) return bad;
  try {
    mkdirSync(dirname(target), { recursive: true });
    return writeAtomic(target, content)
      ? { ok: true, path: target }
      : { ok: false, error: `cannot write payload to ${target}` };
  } catch (error) {
    return fsErr(error);
  }
}
