import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const PIN_REL = "skills/agent-orchestration/scripts/engine-node.txt";
const BUNDLE_REL = "skills/agent-orchestration/scripts/engine.mjs";
const ENGINE_TXT_REL = "skills/agent-orchestration/scripts/engine.txt";
const ROW_RE = /^((?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)) node ([0-9a-f]{64})$/u;
const ENGINE_ROW_RE =
  /^((?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)) [a-z0-9-]+ [0-9a-f]{64}$/u;
const FORMAT_HINT =
  "write one LF-terminated row '<major>.<minor>.<patch> node <64-hex-sha256>' in " + PIN_REL;

export type NodePinRow = {
  version: string;
  sha256: string;
};

export type NodePinResult = {
  ok: boolean;
  version?: string;
  sha256?: string;
  error?: string;
};

export function parseNodePinRow(text: string): NodePinRow {
  if (text.includes("\r")) {
    throw new Error(`${PIN_REL} uses CRLF; action: ${FORMAT_HINT}`);
  }
  if (!text.endsWith("\n")) {
    throw new Error(`${PIN_REL} must end with a single LF; action: ${FORMAT_HINT}`);
  }
  const rows = text.slice(0, -1).split("\n");
  if (rows.length !== 1) {
    throw new Error(`${PIN_REL} must contain exactly one row; action: ${FORMAT_HINT}`);
  }
  const match = ROW_RE.exec(rows[0] ?? "");
  if (match === null || match[1] === undefined || match[2] === undefined) {
    throw new Error(`${PIN_REL} row is malformed; action: ${FORMAT_HINT}`);
  }
  return { version: match[1], sha256: match[2] };
}

function readEngineTxtVersion(root: string): string | undefined {
  const path = join(root, ENGINE_TXT_REL);
  if (!existsSync(path)) return undefined;
  const text = readFileSync(path, "utf8");
  const versions = new Set<string>();
  for (const line of text.split("\n")) {
    if (line === "") continue;
    const match = ENGINE_ROW_RE.exec(line);
    if (match?.[1] !== undefined) versions.add(match[1]);
  }
  return versions.size === 1 ? [...versions][0] : undefined;
}

function localEngineTags(root: string): string[] {
  const git = spawnSync("git", ["tag", "--list", "engine-v*"], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, GIT_CEILING_DIRECTORIES: dirname(resolve(root)) },
  });
  if (git.status !== 0) return [];
  return git.stdout
    .split("\n")
    .map((tag) => tag.trim())
    .filter((tag) => tag.startsWith("engine-v"))
    .map((tag) => tag.slice("engine-v".length));
}

export function checkNodePin(
  root: string,
  listTags: (repoRoot: string) => readonly string[] = localEngineTags,
): NodePinResult {
  const pinPath = join(root, PIN_REL);
  if (!existsSync(pinPath) || !lstatSync(pinPath).isFile()) {
    return {
      ok: false,
      error: `${PIN_REL} is missing; action: ${FORMAT_HINT}`,
    };
  }
  let row: NodePinRow;
  try {
    row = parseNodePinRow(readFileSync(pinPath, "utf8"));
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
  const bundlePath = join(root, BUNDLE_REL);
  if (!existsSync(bundlePath) || !lstatSync(bundlePath).isFile()) {
    return {
      ok: false,
      error: `${BUNDLE_REL} is missing; action: download agent-orchestration-node.mjs from engine-v${row.version} to ${BUNDLE_REL}`,
    };
  }
  const bytes = readFileSync(bundlePath);
  if (bytes.length === 0) {
    return {
      ok: false,
      error: `${BUNDLE_REL} is empty; action: download agent-orchestration-node.mjs from engine-v${row.version} to ${BUNDLE_REL}`,
    };
  }
  const actual = createHash("sha256").update(bytes).digest("hex");
  if (actual !== row.sha256) {
    return {
      ok: false,
      error: `${BUNDLE_REL} sha256 mismatch: ${PIN_REL} pins ${row.sha256}, actual is ${actual}; action: update ${BUNDLE_REL} and ${PIN_REL} together from engine-v${row.version}`,
    };
  }
  const binVersion = readEngineTxtVersion(root);
  const tags = listTags(root);
  const matchesBin = binVersion !== undefined && row.version === binVersion;
  const matchesTag = tags.includes(row.version);
  if (!matchesBin && !matchesTag) {
    return {
      ok: false,
      error: `${PIN_REL} version ${row.version} matches neither ${ENGINE_TXT_REL} (${binVersion ?? "absent"}) nor any local engine-v* tag; action: pin a released engine version from ${ENGINE_TXT_REL} or an engine-v<version> tag`,
    };
  }
  return { ok: true, version: row.version, sha256: actual };
}

const scriptPath = fileURLToPath(import.meta.url);
if (process.argv[1] !== undefined && resolve(process.argv[1]) === scriptPath) {
  const repoRoot = fileURLToPath(new URL("../../..", import.meta.url)).replace(/\/$/u, "");
  const result = checkNodePin(repoRoot);
  if (!result.ok) {
    console.error(`error: node-pin-check: ${result.error}`);
    process.exitCode = 1;
  } else {
    console.log(`ok: node bundle pin verified (${result.version} ${result.sha256?.slice(0, 12)})`);
  }
}
