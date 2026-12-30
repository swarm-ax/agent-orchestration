import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { gitEnv, isPinChanged, verifyPinReleaseIfChanged } from "./node-pin-release.ts";

const PIN_REL = "skills/agent-orchestration/scripts/engine-node.txt";
const BUNDLE_REL = "skills/agent-orchestration/scripts/engine.mjs";
const ENGINE_TXT_REL = "skills/agent-orchestration/scripts/engine.txt";
const ASSET_NAME = "agent-orchestration-node.mjs";
const WAIT_SECONDS = 300;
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
  warning?: string;
  error?: string;
};

export type NodePinOptions = {
  base?: string | undefined;
  waitSeconds?: number | undefined;
  listTags?: ((repoRoot: string) => readonly string[]) | undefined;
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
  const versions = new Set<string>();
  for (const line of readFileSync(path, "utf8").split("\n")) {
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
    env: gitEnv(root),
  });
  if (git.status !== 0) return [];
  return git.stdout
    .split("\n")
    .map((tag) => tag.trim())
    .filter((tag) => tag.startsWith("engine-v"))
    .map((tag) => tag.slice("engine-v".length));
}

function readPinRow(root: string): NodePinRow | string {
  const pinPath = join(root, PIN_REL);
  if (!existsSync(pinPath) || !lstatSync(pinPath).isFile()) {
    return `${PIN_REL} is missing; action: ${FORMAT_HINT}`;
  }
  try {
    return parseNodePinRow(readFileSync(pinPath, "utf8"));
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

function readValidatedBundle(
  root: string,
  row: NodePinRow,
): { bytes: Buffer; actual: string } | string {
  const bundlePath = join(root, BUNDLE_REL);
  if (!existsSync(bundlePath) || !lstatSync(bundlePath).isFile()) {
    return `${BUNDLE_REL} is missing; action: download ${ASSET_NAME} from engine-v${row.version} to ${BUNDLE_REL}`;
  }
  const bytes = readFileSync(bundlePath);
  if (bytes.length === 0) {
    return `${BUNDLE_REL} is empty; action: download ${ASSET_NAME} from engine-v${row.version} to ${BUNDLE_REL}`;
  }
  const actual = createHash("sha256").update(bytes).digest("hex");
  if (actual !== row.sha256) {
    return `${BUNDLE_REL} sha256 mismatch: ${PIN_REL} pins ${row.sha256}, actual is ${actual}; action: update ${BUNDLE_REL} and ${PIN_REL} together from engine-v${row.version}`;
  }
  return { bytes, actual };
}

function driftMessage(pinVersion: string, binVersion: string): string {
  return `${PIN_REL} pins ${pinVersion} while ${ENGINE_TXT_REL} pins ${binVersion}; action: refresh with gh release download engine-v${binVersion} -p ${ASSET_NAME} -O ${BUNDLE_REL} --clobber && printf '%s node %s\\n' ${binVersion} "$(sha256sum ${BUNDLE_REL} | cut -d' ' -f1)" > ${PIN_REL}`;
}

function checkVersionDrift(
  root: string,
  row: NodePinRow,
  binVersion: string,
  actual: string,
  base: string | undefined,
): NodePinResult {
  const message = driftMessage(row.version, binVersion);
  let pinChanged = false;
  if (base !== undefined && base !== "") {
    try {
      pinChanged = isPinChanged(root, base, [ENGINE_TXT_REL, PIN_REL, BUNDLE_REL]);
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }
  if (pinChanged) return { ok: false, error: message };
  return { ok: true, version: row.version, sha256: actual, warning: message };
}

export function checkNodePin(
  root: string,
  optionsOrTags?: NodePinOptions | ((repoRoot: string) => readonly string[]),
): NodePinResult {
  const options: NodePinOptions =
    typeof optionsOrTags === "function" ? { listTags: optionsOrTags } : (optionsOrTags ?? {});
  // The signed engine replaced the bundled one; a pin that comes back is still checked.
  if (![PIN_REL, BUNDLE_REL].some((path) => existsSync(join(root, path)))) return { ok: true };
  const row = readPinRow(root);
  if (typeof row === "string") return { ok: false, error: row };
  const bundle = readValidatedBundle(root, row);
  if (typeof bundle === "string") return { ok: false, error: bundle };
  const binVersion = readEngineTxtVersion(root);
  const tags = (options.listTags ?? localEngineTags)(root);
  if (binVersion !== row.version && !tags.includes(row.version)) {
    return {
      ok: false,
      error: `${PIN_REL} version ${row.version} matches neither ${ENGINE_TXT_REL} (${binVersion ?? "absent"}) nor any local engine-v* tag; action: pin a released engine version from ${ENGINE_TXT_REL} or an engine-v<version> tag, or run git fetch --tags origin`,
    };
  }
  const hasBase = options.base !== undefined && options.base !== "";
  if (hasBase) {
    const releaseError = verifyPinReleaseIfChanged(
      root,
      options.base ?? "",
      row.version,
      row.sha256,
      bundle.bytes,
      options.waitSeconds ?? WAIT_SECONDS,
      { pinRel: PIN_REL, bundleRel: BUNDLE_REL, assetName: ASSET_NAME },
    );
    if (releaseError !== undefined) return { ok: false, error: releaseError };
  }
  if (binVersion !== undefined && row.version !== binVersion) {
    return checkVersionDrift(root, row, binVersion, bundle.actual, options.base);
  }
  return {
    ok: true,
    version: row.version,
    sha256: bundle.actual,
  };
}

if (import.meta.main) {
  const defaultRoot = fileURLToPath(new URL("../../..", import.meta.url)).replace(/\/$/u, "");
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      root: { type: "string" },
      base: { type: "string" },
      "wait-seconds": { type: "string" },
    },
  });
  const root = values.root !== undefined ? resolve(values.root) : defaultRoot;
  const waitRaw = values["wait-seconds"];
  const waitSeconds = waitRaw !== undefined ? Number(waitRaw) : undefined;
  const result = checkNodePin(root, { base: values.base, waitSeconds });
  if (!result.ok) {
    console.error(`error: node-pin-check: ${result.error}`);
    process.exitCode = 1;
  } else {
    if (result.warning !== undefined) console.warn(`warning: node-pin-check: ${result.warning}`);
    console.log(
      result.version === undefined
        ? "ok: the skill bundles no Node engine"
        : `ok: node bundle pin verified (${result.version} ${result.sha256?.slice(0, 12)})`,
    );
  }
}
