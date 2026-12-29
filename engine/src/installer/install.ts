import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { join } from "node:path";

import { tryLockDb } from "../commands/shared/lock-db.ts";
import { defaultCacheDir } from "../lifecycle-install-command.ts";
import {
  codeOf,
  messageOf,
  replaceFile,
  sha256,
  stagePath,
  syncDir,
  writeStaged,
} from "./files.ts";
import { collectGarbage, currentLink, type GcReport } from "./gc.ts";
import { fallback, writeHealth, type Fallback, type Outcome, type Release } from "./health.ts";
import * as spec from "./host-info.ts";
import { checkPin } from "./pin.ts";

const { InstallError } = spec;
const MAX_REDIRECTS = 5;
export type InstallOptions = {
  env?: NodeJS.ProcessEnv;
  host?: spec.Host;
  now?: number;
  fetch?: (url: string, init: { signal: AbortSignal; redirect: "manual" }) => Promise<Response>;
  selfCheck?: (binary: string) => unknown;
  /** The text of the `engine.txt` that must pin the same release as the manifest. */
  pins?: string | undefined;
  verifyProvenance?: (binary: string, reference: string) => void | Promise<void>;
};
type Installed = {
  status: "installed" | "cached";
  engine: "native";
  reason: null;
  path: string;
  gc: GcReport | { error: string };
};
/** Set when the outcome stands but `native.health.json` could not be written. */
type Recorded = { health_error?: string };
type Job = Release & { manifest: spec.Manifest; asset: spec.Asset; options: InstallOptions };

function ownDir(path: string, created: string[]): void {
  if (fs.lstatSync(path, { throwIfNoEntry: false }) === undefined) {
    fs.mkdirSync(path, 0o700);
    created.unshift(path);
  }
  const found = fs.lstatSync(path);
  if (!found.isDirectory() || found.uid !== process.getuid?.())
    throw new Error(`${path} is not a directory this user owns`);
}

/** Follows redirects itself, so that a disallowed target never gets a request. */
async function request(start: string, get: NonNullable<InstallOptions["fetch"]>) {
  const signal = AbortSignal.timeout(300_000);
  let url = start;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const response = await get(url, { signal, redirect: "manual" });
    if (![301, 302, 303, 307, 308].includes(response.status)) return response;
    await response.body?.cancel();
    const next = URL.parse(response.headers.get("location") ?? "", url);
    if (next === null || !spec.isAllowedUrl(next, url.startsWith("http:")))
      throw new Error(`redirect to a disallowed URL (${next?.protocol}//${next?.host})`);
    url = next.href;
  }
  throw new Error(`more than ${MAX_REDIRECTS} redirects`);
}

async function download({ asset, version, options }: Job): Promise<Uint8Array> {
  const env = options.env ?? process.env;
  if (env.AO_OFFLINE === "1") throw new InstallError("offline", "AO_OFFLINE=1 forbids downloads");
  const url = spec.assetUrl(asset, version, env.AO_RELEASE_BASE_URL);
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    const response = await request(url, options.fetch ?? fetch);
    if (!response.ok || response.body === null) throw new Error(`HTTP ${response.status}`);
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > asset.bytes) break;
      chunks.push(chunk);
    }
  } catch (error) {
    throw new InstallError("offline", `Cannot download ${url}: ${messageOf(error)}`);
  }
  const bytes = Buffer.concat(chunks);
  if (size === asset.bytes && sha256(bytes) === asset.sha256) return bytes;
  throw new InstallError("sha_mismatch", `${url} does not match its pinned size and SHA-256`);
}

class NativeStartError extends InstallError {
  constructor(binary: string, detail: string) {
    super("skew", `${binary} --self-check failed: ${detail}`);
  }
}

function nativeSelfCheck(binary: string): unknown {
  const timeout = 10_000;
  const run = spawnSync(binary, ["--self-check"], { encoding: "utf8", timeout });
  if (["EACCES", "EPERM"].includes(codeOf(run.error)) || run.signal === "SIGKILL")
    throw new InstallError("blocked", `The host refused to run ${binary}`);
  if (run.status !== 0) {
    const detail = run.error?.message ?? (run.stderr.trim() || `exit status ${run.status}`);
    throw new NativeStartError(binary, detail);
  }
  return JSON.parse(run.stdout);
}

async function verifyBinary(binary: string, { manifest, options }: Job): Promise<void> {
  let built: Record<string, unknown> | null;
  try {
    built = (options.selfCheck ?? nativeSelfCheck)(binary) as typeof built;
  } catch (error) {
    if (error instanceof InstallError) throw error;
    throw new InstallError("skew", `${binary} --self-check failed: ${messageOf(error)}`);
  }
  const { version, sourceTree, sourceHash, provenance } = manifest;
  if (sourceHash !== undefined) {
    if (built?.schema !== 2 || built.source_hash !== sourceHash)
      throw new InstallError("skew", `The binary does not match source_hash ${sourceHash}`);
  } else if (built?.source_tree !== sourceTree || built?.engine_version !== version)
    throw new InstallError("skew", `The binary is not ${version} from source_tree ${sourceTree}`);
  try {
    if (options.verifyProvenance !== undefined) {
      if (provenance === undefined) throw new Error("The manifest has no provenance reference");
      await options.verifyProvenance(binary, provenance);
    }
  } catch (error) {
    throw new InstallError("provenance", messageOf(error));
  }
}

const isPlainFile = (path: string): boolean =>
  fs.lstatSync(path, { throwIfNoEntry: false })?.isFile() === true;

function isVerified(binary: string, digest: string): boolean {
  const marker = binary + ".verified";
  return (
    [binary, marker].every(isPlainFile) &&
    (fs.lstatSync(binary).mode & 0o100) !== 0 &&
    fs.readFileSync(marker, "utf8") === digest + "\n" &&
    sha256(fs.readFileSync(binary)) === digest
  );
}

async function place(dir: string, binary: string, job: Job): Promise<void> {
  for (const stale of [binary + ".verified", binary]) fs.rmSync(stale, { force: true });
  const staged = stagePath(dir);
  try {
    writeStaged(staged, await download(job), 0o755);
    await verifyBinary(staged, job);
    fs.renameSync(staged, binary);
    syncDir(dir);
    replaceFile(dir, "orch.verified", job.sha256 + "\n");
  } finally {
    fs.rmSync(staged, { force: true });
  }
}

function activate(cache: string, link: string): void {
  const staged = stagePath(cache);
  fs.symlinkSync(link, staged);
  try {
    fs.renameSync(staged, join(cache, "current"));
  } finally {
    fs.rmSync(staged, { force: true });
  }
  fs.rmSync(join(cache, "current.blocked"), { recursive: true, force: true });
  syncDir(cache);
}

function block(cache: string): void {
  fs.rmSync(join(cache, "current.blocked"), { recursive: true, force: true });
  fs.renameSync(join(cache, "current"), join(cache, "current.blocked"));
}

function dropEmpty(dirs: string[]): void {
  try {
    for (const dir of dirs) if (fs.lstatSync(dir).isDirectory()) fs.rmdirSync(dir);
  } catch {
    // A directory that still holds a release stays.
  }
}

function jobLink(job: Job): string {
  return `${job.version}/${job.target}-${job.sha256.slice(0, 12)}`;
}

async function installLocked(cache: string, job: Job): Promise<Installed> {
  if (job.options.pins !== undefined)
    checkPin(job.options.pins, job.version, job.target, job.sha256);
  const active = currentLink(cache);
  const link = jobLink(job);
  const versionDir = join(cache, job.version);
  const dir = join(cache, link);
  const path = join(dir, "orch");
  const created: string[] = [];
  let cached = false;
  try {
    ownDir(versionDir, created);
    ownDir(dir, created);
    cached = isVerified(path, job.sha256);
    await (cached ? verifyBinary(path, job) : place(dir, path, job));
  } catch (error) {
    if (cached && active === link && error instanceof InstallError && error.reason === "blocked")
      block(cache);
    dropEmpty(created);
    throw error;
  }
  const now = job.options.now ?? Date.now();
  fs.utimesSync(dir, now / 1000, now / 1000);
  syncDir(versionDir);
  activate(cache, link);
  const done = { status: cached ? "cached" : "installed", engine: "native", reason: null } as const;
  try {
    return { ...done, path, gc: collectGarbage(cache, now, false, { keep: job.version }) };
  } catch (error) {
    return { ...done, path, gc: { error: messageOf(error) } };
  }
}

/** Written under the install lock, so the record always describes the last install that held it. */
function recorded<T extends Outcome>(cache: string, job: Job, result: T): T & Recorded {
  try {
    writeHealth(cache, result, job, job.options.now ?? Date.now());
    return result;
  } catch (error) {
    return { ...result, health_error: messageOf(error) };
  }
}

async function installPreferred(cache: string, job: Job, platform: string) {
  const target = job.target.replace("-gnu", "-musl");
  const asset = target === job.target ? undefined : job.manifest.assets.get(target);
  const musl = asset === undefined ? undefined : { ...job, target, asset, sha256: asset.sha256 };
  // Recheck the active fallback instead of retrying the GNU download for the same release.
  const preferred = musl !== undefined && currentLink(cache) === jobLink(musl) ? musl : job;
  try {
    return recorded(cache, preferred, await installLocked(cache, preferred));
  } catch (error) {
    if (!(error instanceof NativeStartError) || musl === undefined || preferred === musl)
      return recorded(cache, preferred, fallback(error, platform));
    const result = await installLocked(cache, musl).catch((muslError: unknown) =>
      fallback(muslError, platform),
    );
    return recorded(cache, musl, result);
  }
}

export async function install(
  raw: unknown,
  options: InstallOptions = {},
): Promise<(Installed | Fallback) & Recorded> {
  const host = options.host ?? spec.hostInfo();
  let lock: ReturnType<typeof tryLockDb>;
  try {
    const target = spec.detectTarget(host);
    const manifest = spec.parseManifest(raw);
    const asset = manifest.assets.get(target);
    if (asset === undefined)
      throw new InstallError("unsupported", `The manifest pins no binary for ${target}`);
    const cache = defaultCacheDir(options.env ?? process.env);
    fs.mkdirSync(cache, { recursive: true, mode: 0o700 });
    lock = tryLockDb(join(cache, "install.lock.sqlite"));
    if (lock === undefined)
      throw new InstallError("lock_busy", `Another install is running in ${cache}`);
    const { version } = manifest;
    const job = { version, target, sha256: asset.sha256, manifest, asset, options };
    return await installPreferred(cache, job, host.platform);
  } catch (error) {
    return fallback(error, host.platform);
  } finally {
    lock?.release();
  }
}
