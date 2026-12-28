// Pure payload formatting, ledger row building, CLI output formatting, and atomic private file
// writing for `orch launch` (parity with `orch_dispatch_launch.py` and `orch_launch_reporting.py`).
import { lstatSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

import { writeAtomic } from "../commands/board/snapshot.ts";
import { shellQuote } from "./pycompat.ts";

export const PLAIN_PAYLOAD_MARKER = "<!-- orch.py launch payload -->";
const SPEC_EXTENSIONS = [".launch.yaml", ".launch.yml", ".yaml", ".yml"] as const;
const MAX_LINE_LENGTH = 350;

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
export type PrivateWriteResult =
  | { ok: true; path: string }
  | { ok: false; error: string; code?: string };

const hasText = (v: string | null | undefined): v is string =>
  v !== undefined && v !== null && v !== "";

function pyJsonDumps(value: unknown, indent?: number): string {
  const raw = JSON.stringify(value, null, indent);
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    out += code >= 0x80 ? `\\u${code.toString(16).padStart(4, "0")}` : raw[i];
  }
  return out;
}

export function defaultPayloadPath(specPath: string, harness?: string | null): string {
  const isJson =
    harness === undefined || harness === null || harness === "t3" || harness === "codex";
  const base = resolve(specPath);
  const ext = SPEC_EXTENSIONS.find((candidate) => base.endsWith(candidate));
  return (
    (ext === undefined ? base : base.slice(0, -ext.length)) +
    (isJson ? ".payload.json" : ".payload.txt")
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

export const renderPayloadJson = (payload: LaunchPayload): string => pyJsonDumps(payload, 2) + "\n";
export const renderPayloadText = (message: string): string =>
  message.startsWith(`${PLAIN_PAYLOAD_MARKER}\n`) ? message : `${PLAIN_PAYLOAD_MARKER}\n${message}`;
export const renderLaunchPayload = (payload: LaunchPayload, plain: boolean): string =>
  plain ? renderPayloadText(payload.message) : renderPayloadJson(payload);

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
  const codexHome = hasText(input.codexHome) ? resolve(input.codexHome) : undefined;
  const env = codexHome !== undefined ? ["env", `CODEX_HOME=${codexHome}`] : [];
  const command = `cd ${shellQuote(input.workdir)} && ${[...env, ...argv].map(shellQuote).join(" ")} < /dev/null`;
  return codexHome === undefined ? { argv, command } : { argv, codexHome, command };
}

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
  return {
    event: "select-receipt",
    ts: i.ts,
    repo: i.repo,
    ref: i.ref,
    run_id: i.runId,
    role: i.role,
    complexity: i.complexity,
    risk: i.risk,
    rubric: i.rubric,
    rung: i.rung,
    service_tier: i.serviceTier,
    candidates: [...i.candidates],
    provider_instance: i.providerInstance,
    score_breakdown: i.scoreBreakdown,
    provisional: i.provisional,
    ...(i.briefSha !== undefined ? { brief_sha: i.briefSha } : {}),
    ...(i.paths !== undefined ? { paths: [...i.paths] } : {}),
    ...(i.taskShape !== undefined ? { task_shape: i.taskShape } : {}),
    ...(i.quotaReasonMask !== undefined ? { quota_reason_mask: i.quotaReasonMask } : {}),
    ...(i.surfaceRule !== undefined ? { surface_rule: i.surfaceRule } : {}),
  };
}

export const renderSelectLedgerLine = (row: Record<string, unknown>): string =>
  pyJsonDumps(row) + "\n";

type LaunchReportInput = {
  role: "implementer" | "reviewer" | "orchestrator";
  roleHeading: string;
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
  isCodex: boolean;
  sameRungs?: readonly string[];
  switchRung?: string | null;
  phaseRef?: string | null;
  assetsPath?: string | null;
  defaultAssetsPath?: string | null;
  reviewerLines?: readonly string[];
  reviewerActionSuffix?: string;
  detailLines?: readonly string[];
  preNotes?: readonly string[];
  notes?: readonly string[];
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
    resolve(input.assetsPath) !== resolve(input.defaultAssetsPath)
  ) {
    optional.unshift(["--assets", shellQuote(resolve(input.assetsPath))]);
  }
  const tierFlag = input.serviceTier !== "default" ? ` --service-tier ${input.serviceTier}` : "";
  const required = `--role ${input.role} --complexity ${input.complexity} --risk ${input.risk} --provider ${input.provider} --model ${input.modelId} --effort ${input.effort}${tierFlag} --rubric ${input.rubricStr} --requested ${reqStr} --ref ${input.ref}`;
  const dropped: [string, string][] = [];
  let line = "";
  for (let step = optional.length; step >= 0; step--) {
    line = "log: orch.py log " + optional.map(([k, v]) => `${k} ${v} `).join("") + required;
    if (line.length <= MAX_LINE_LENGTH || optional.length === 0) break;
    const removed = optional.shift();
    if (removed) dropped.push(removed);
  }
  const lost = dropped.filter(([k]) => k !== "--event").map(([k, v]) => `${k} ${v}`);
  return {
    notes:
      lost.length > 0
        ? [`note: the log: line omits ${lost.join(", ")} to fit; add them when you run it`]
        : [],
    line,
  };
}

export function formatLaunchOutput(input: LaunchReportInput): LaunchCliOutput {
  const reqStr = `${input.provider}:${input.modelId}@${input.effort}`;
  const stdout = [input.roleHeading, `requested: ${reqStr} (service_tier=${input.serviceTier})`];
  if (input.role === "orchestrator") {
    stdout.push(
      `ladder: ${(input.sameRungs ?? []).join(" -> ")}${hasText(input.switchRung) ? ` ; provider switch: ${input.switchRung}` : ""}`,
    );
  } else if (input.role === "reviewer" && input.reviewerLines !== undefined) {
    stdout.push(...input.reviewerLines);
  }
  stdout.push(
    ...(input.detailLines ?? []),
    ...(input.preNotes ?? []),
    ...(input.notes ?? []),
    `payload: ${input.outPath}`,
  );
  const log = formatLogLine(input, reqStr);
  const verify =
    "run dispatch-check with the launch observation and requested selection" +
    (input.reviewerActionSuffix ?? "");
  let act = `call t3_thread_launch with the JSON in ${input.outPath}; then ${verify}`;
  if (`action: ${act}`.length > MAX_LINE_LENGTH) {
    act = `call t3_thread_launch with the JSON in the payload: path above; then ${verify}`;
  }
  if (input.harness !== "t3" && input.harness !== "codex") {
    act = `send the text payload using the selected harness; then ${verify}`;
  }
  if (input.isCodex) {
    act = `run command from the payload, record thread.started.thread_id, then ${verify}`;
  }
  return { stdout: [...stdout, ...log.notes, log.line, `action: ${act}`], stderr: [] };
}

type CompiledReportInput = {
  roleHeading: string;
  requested: string;
  outPath?: string | null;
  plain: boolean;
  isCodex: boolean;
  printBrief?: boolean;
  selectionId?: string | null;
  verifyCommand?: string | null;
  reviewerLines?: readonly string[];
  reviewerActionSuffix?: string;
  preNotes?: readonly string[];
  notes?: readonly string[];
};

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
  if (input.printBrief === true) {
    return {
      stdout: [
        ...stdout,
        `action: run launch without --print-brief to write a dispatch payload and record its selection${tail}`,
      ],
      stderr: [],
    };
  }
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

export const formatPrepareOutput = (input: CompiledReportInput): LaunchCliOutput =>
  formatCompiledLaunchOutput(input);

export function isLaunchPayloadFile(path: string): boolean {
  try {
    const text = readFileSync(path, "utf8");
    const nl = text.indexOf("\n");
    const first = nl < 0 ? text : text.slice(0, nl);
    if ((first.endsWith("\r") ? first.slice(0, -1) : first) === PLAIN_PAYLOAD_MARKER) return true;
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

export function writePrivatePayload(outPath: string, content: string): PrivateWriteResult {
  if (outPath === "" || outPath.includes("\0")) {
    return { ok: false, error: "payload path must be a non-empty path without NUL bytes" };
  }
  const target = resolve(outPath);
  try {
    if (lstatSync(target).isSymbolicLink()) {
      return { ok: false, error: `refusing to overwrite symlink at ${target}`, code: "ELOOP" };
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") {
      return {
        ok: false,
        error: (error as Error).message,
        ...(code === undefined ? {} : { code }),
      };
    }
  }
  try {
    mkdirSync(dirname(target), { recursive: true });
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    return { ok: false, error: err.message, ...(err.code === undefined ? {} : { code: err.code }) };
  }
  return writeAtomic(target, content)
    ? { ok: true, path: target }
    : { ok: false, error: `cannot write payload to ${target}` };
}
