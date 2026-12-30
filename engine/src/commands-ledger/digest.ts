import {
  closeSync,
  constants,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
  type Stats,
} from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

import { assistantFinal, type CodexRecord } from "../codex-assistant-final.ts";
import { pythonRegex } from "../parity/regex.ts";
import { readRegularFile } from "../regular-file.ts";
import { parseFlags, text, type Spec } from "./argv.ts";
import { dumpsReceiptAscii, recoverReceipt } from "./digest-receipt.ts";
import {
  answerLedger,
  defer as deferFeature,
  rejectInput,
  handled,
  refuse,
  type LedgerCommandResult,
  type LedgerEnv,
} from "./report-refusal.ts";

const DIGEST: Spec = {
  command: "digest",
  valued: {
    "--from": ["codex", "t3"],
    "--input": null,
    "--state-db": null,
    "--run-id": null,
  },
  switches: [],
  required: ["--from"],
};

const DEFAULT_T3_DB = "~/.t3/userdata/statev2.sqlite";
const MAX_ROLLOUT_BYTES = 64 * 1024 * 1024;
const NO_SOURCE =
  "action: use a prepared checkout and a readable terminal report source, or ask the child for its orch-receipt block";
const strictUtf8 = new TextDecoder("utf-8", { fatal: true });
const lineSplit = pythonRegex(String.raw`\r\n|\n|\r`);

const T3_TERMINAL_SQL = `
  SELECT json_extract(message.payload_json, '$.text') AS text
  FROM orchestration_v2_projection_messages AS message
  JOIN orchestration_v2_projection_runs AS run ON run.run_id = message.run_id
    AND run.thread_id = message.thread_id
  JOIN orchestration_v2_projection_nodes AS node ON node.node_id = message.node_id
    AND node.run_id = message.run_id AND node.thread_id = message.thread_id
  WHERE run.run_id = ? AND run.completed_at IS NOT NULL
    AND run.status IN ('completed', 'failed', 'cancelled', 'interrupted', 'rolled_back')
    AND message.role = 'assistant' AND message.streaming = 0
    AND node.kind = 'assistant_message' AND instr(node.node_id, ':thinking:') = 0
    AND node.parent_node_id = (
      SELECT root_node_id FROM orchestration_v2_projection_run_attempts
      WHERE run_id = run.run_id ORDER BY attempt_ordinal DESC LIMIT 1
    )
  ORDER BY message.created_at DESC, message.message_id DESC LIMIT 1
`;

type CodexScan = {
  turn: string | undefined;
  candidate: string | undefined;
  final: string | undefined;
};

function expandSourcePath(path: string, env: LedgerEnv): string {
  if (path.split("/").includes("..")) rejectInput("parent path segment needs Python");
  if (path === "~" || path.startsWith("~/")) {
    const home = env.env?.HOME;
    if (typeof home !== "string" || home === "") rejectInput("HOME unset for tilde path");
    return path === "~" ? home : resolve(home, path.slice(2));
  }
  if (path.startsWith("~")) rejectInput("named-user tilde path needs Python");
  return resolve(env.cwd, path);
}

function inspectRegularFile(full: string): "missing" | "file" {
  let info: Stats;
  try {
    info = lstatSync(full);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "missing";
    return rejectInput("source present, unreadable or defaulted");
  }
  if (info.isSymbolicLink()) {
    try {
      info = statSync(full);
    } catch {
      return rejectInput("source present, unreadable or defaulted");
    }
  }
  if (!info.isFile()) rejectInput("source present, unreadable or defaulted");
  return "file";
}

function parseCodexRecord(line: string): CodexRecord | null {
  try {
    const value: unknown = JSON.parse(line);
    return value !== null && typeof value === "object" ? value : null;
  } catch {
    return null;
  }
}

function scanCodexLine(scan: CodexScan, line: string): void {
  const record = parseCodexRecord(line);
  if (record === null) return;
  const event = record.type === "event_msg" ? record.payload?.type : undefined;
  const turnId = record.payload?.turn_id;
  if (event === "task_started" || event === "turn_started") {
    scan.turn = turnId;
    scan.candidate = undefined;
    scan.final = undefined;
  } else if (event === "task_complete" || event === "turn_aborted") {
    if (scan.turn !== undefined && turnId !== scan.turn) return;
    scan.final = event === "task_complete" ? scan.candidate : undefined;
    scan.candidate = undefined;
    scan.turn = undefined;
  } else {
    const finalText = assistantFinal(record);
    if (finalText !== undefined) {
      scan.candidate = finalText;
      scan.final = undefined;
    }
  }
}

function readCodex(full: string): string | undefined {
  let size: number;
  try {
    size = statSync(full).size;
  } catch {
    return rejectInput("source unreadable");
  }
  if (size > MAX_ROLLOUT_BYTES) rejectInput("source too large for sync digest");
  let decoded: string;
  try {
    decoded = strictUtf8.decode(readRegularFile(full));
  } catch {
    return rejectInput("source unreadable or invalid utf-8");
  }
  const scan: CodexScan = { turn: undefined, candidate: undefined, final: undefined };
  for (const line of decoded.split(lineSplit)) scanCodexLine(scan, line);
  return scan.final;
}

function readT3(realPath: string, run: string): string | undefined {
  let db: DatabaseSync;
  try {
    // The database can switch to WAL after the header check.
    db = new DatabaseSync(pathToFileURL(realPath).href + "?mode=ro&immutable=1", {
      readOnly: true,
    });
  } catch {
    return rejectInput("SQLite immutable open failed");
  }
  try {
    const row = db.prepare(T3_TERMINAL_SQL).get(run);
    return typeof row?.text === "string" ? row.text : undefined;
  } catch {
    return undefined;
  } finally {
    db.close();
  }
}

function isWalDatabase(full: string): boolean {
  const header = Buffer.alloc(20);
  const fd = openSync(full, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    return (
      readSync(fd, header, 0, header.length, 0) === header.length &&
      header.toString("latin1", 0, 16) === "SQLite format 3\0" &&
      (header[18] === 2 || header[19] === 2)
    );
  } finally {
    closeSync(fd);
  }
}

/**
 * `orch.py digest`: flag validation, missing sources, and reading a Codex rollout JSONL or T3
 * read-only state database to extract the terminal receipt (matching `receipt-digest.ts`).
 */
export function runDigest(argv: readonly string[], env: LedgerEnv): LedgerCommandResult {
  return answerLedger("digest", argv, () => {
    const flags = parseFlags(DIGEST, argv);
    const input = text(flags, "--input");
    const run = text(flags, "--run-id");
    const db = text(flags, "--state-db");
    const codex = text(flags, "--from") === "codex";
    if (codex ? input === "" || run !== "" || db !== "" : run === "" || input !== "")
      refuse(
        "run digest --from codex --input FILE or digest --from t3 --run-id ID [--state-db FILE]",
      );
    const full = expandSourcePath(codex ? input : db !== "" ? db : DEFAULT_T3_DB, env);
    if (inspectRegularFile(full) === "missing") return handled(1, [NO_SOURCE]);
    const report = codex ? readCodex(full) : readT3Safe(full, run);
    if (report === undefined) return handled(1, [NO_SOURCE]);
    try {
      const receipt = recoverReceipt(report);
      return receipt === null ? handled(1, [NO_SOURCE]) : handled(0, [dumpsReceiptAscii(receipt)]);
    } catch {
      return handled(1, [NO_SOURCE]);
    }
  });
}

function readT3Safe(full: string, run: string): string | undefined {
  let realPath: string;
  let wal: boolean;
  try {
    realPath = realpathSync(full);
    wal =
      isWalDatabase(realPath) ||
      lstatSync(realPath + "-wal", { throwIfNoEntry: false }) !== undefined ||
      lstatSync(realPath + "-shm", { throwIfNoEntry: false }) !== undefined;
  } catch {
    return undefined;
  }
  if (wal) deferFeature("WAL database needs Python");
  return readT3(realPath, run);
}
