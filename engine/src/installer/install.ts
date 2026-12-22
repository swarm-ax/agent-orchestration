import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { join } from "node:path";

import { tryLockDb } from "../commands/shared/lock-db.ts";
import { defaultCacheDir } from "../lifecycle-install-command.ts";
import { sqliteCode } from "../projection/sqlite.ts";
import { collectGarbage, currentLink, STAGE_PREFIX, type GcReport } from "./gc.ts";
import * as spec from "./manifest.ts";

const { InstallError } = spec;
type InstallOptions = {
  env?: NodeJS.ProcessEnv;
  host?: spec.Host;
  now?: number;
  fetch?: (url: string, init: { signal: AbortSignal }) => Promise<Response>;
  selfCheck?: (binary: string) => unknown;
  verifyProvenance?: (binary: string, reference: string) => void | Promise<void>;
};
type Installed = {
  status: "installed" | "cached";
  path: string;
  gc: GcReport | { error: string };
};
type Fallback = {
  status: "fallback";
  engine: "node" | "none";
  reason: spec.Reason;
  detail: string;
  action: string;
};
type Job = { manifest: spec.Manifest; asset: spec.Asset; options: InstallOptions };

const ACTIONS: Partial<Record<spec.Reason, string>> = {
  blocked: "allow the binary in the host security policy and rerun the install",
  lock_busy: "rerun after the other install ends",
  offline: "restore network access and rerun the install",
  sandbox: "rerun outside the sandbox or set AO_BIN_CACHE_DIR to a writable directory",
  unsupported: "use a supported Linux or macOS host",
};

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);
const codeOf = (error: unknown): string =>
  String((error as NodeJS.ErrnoException | undefined)?.code ?? "");
const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
const stagePath = (dir: string): string => join(dir, STAGE_PREFIX + randomUUID());

function fallback(error: unknown, platform: string): Fallback {
  const denied = ["EACCES", "EPERM", "EROFS"].includes(codeOf(error));
  let reason: spec.Reason =
    denied || [8, 14].includes(sqliteCode(error) ?? 0) ? "sandbox" : "error";
  if (error instanceof InstallError) reason = error.reason;
  const engine = ["linux", "darwin"].includes(platform) ? "node" : "none";
  const action = ACTIONS[reason] ?? "correct the reported problem and rerun the install";
  return { status: "fallback", engine, reason, detail: messageOf(error), action };
}

function syncDir(path: string): void {
  const fd = fs.openSync(path, "r");
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function ownDir(path: string): void {
  if (fs.lstatSync(path, { throwIfNoEntry: false }) === undefined) fs.mkdirSync(path, 0o700);
  const found = fs.lstatSync(path);
  if (!found.isDirectory() || found.uid !== process.getuid?.())
    throw new Error(`${path} is not a directory this user owns`);
}

function writeStaged(path: string, bytes: Uint8Array, mode: number): void {
  const fd = fs.openSync(path, "wx", 0o600);
  try {
    fs.writeFileSync(fd, bytes);
    fs.fchmodSync(fd, mode);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

async function download({ asset, options }: Job): Promise<Uint8Array> {
  if ((options.env ?? process.env).AO_OFFLINE === "1")
    throw new InstallError("offline", "AO_OFFLINE=1 forbids downloads");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    const signal = AbortSignal.timeout(300_000);
    const response = await (options.fetch ?? fetch)(asset.url, { signal });
    if (!response.ok || response.body === null) throw new Error(`HTTP ${response.status}`);
    const secure = response.url === "" || URL.parse(response.url)?.protocol === "https:";
    if (!secure) await response.body.cancel();
    if (!secure) throw new Error("the redirect left HTTPS");
    for await (const chunk of response.body) {
      chunks.push(chunk);
      size += chunk.length;
      if (size > asset.bytes) break;
    }
  } catch (error) {
    throw new InstallError("offline", `Cannot download ${asset.url}: ${messageOf(error)}`);
  }
  const bytes = Buffer.concat(chunks);
  if (size === asset.bytes && sha256(bytes) === asset.sha256) return bytes;
  throw new InstallError("sha_mismatch", `${asset.url} does not match its pinned size and SHA-256`);
}

function nativeSelfCheck(binary: string): unknown {
  const timeout = 10_000;
  const run = spawnSync(binary, ["--self-check"], { encoding: "utf8", timeout });
  if (["EACCES", "EPERM"].includes(codeOf(run.error)) || run.signal === "SIGKILL")
    throw new InstallError("blocked", `The host refused to run ${binary}`);
  if (run.status !== 0) throw run.error ?? new Error(`exit status ${run.status}`);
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
  const { version, sourceTree, provenance } = manifest;
  if (built?.source_tree !== sourceTree || built.engine_version !== version)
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
    writeStaged(staged, Buffer.from(job.asset.sha256 + "\n"), 0o600);
    fs.renameSync(staged, binary + ".verified");
    syncDir(dir);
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
  fs.rmSync(join(cache, "current.blocked"), { force: true });
  syncDir(cache);
}

async function installLocked(cache: string, link: string, job: Job): Promise<Installed> {
  const active = currentLink(cache);
  const versionDir = join(cache, job.manifest.version);
  const dir = join(cache, link);
  const path = join(dir, "orch");
  ownDir(versionDir);
  ownDir(dir);
  const cached = isVerified(path, job.asset.sha256);
  try {
    await (cached ? verifyBinary(path, job) : place(dir, path, job));
  } catch (error) {
    if (cached && active === link && error instanceof InstallError && error.reason === "blocked")
      fs.renameSync(join(cache, "current"), join(cache, "current.blocked"));
    throw error;
  }
  const now = job.options.now ?? Date.now();
  fs.utimesSync(dir, now / 1000, now / 1000);
  syncDir(versionDir);
  activate(cache, link);
  const status = cached ? "cached" : "installed";
  try {
    return { status, path, gc: collectGarbage(cache, now) };
  } catch (error) {
    return { status, path, gc: { error: messageOf(error) } };
  }
}
export async function install(
  raw: unknown,
  options: InstallOptions = {},
): Promise<Installed | Fallback> {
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
    const link = `${manifest.version}/${target}-${asset.sha256.slice(0, 12)}`;
    return await installLocked(cache, link, { manifest, asset, options });
  } catch (error) {
    return fallback(error, host.platform);
  } finally {
    lock?.release();
  }
}
