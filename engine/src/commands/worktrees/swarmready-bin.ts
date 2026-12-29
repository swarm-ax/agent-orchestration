/**
 * Finds the `swarmready` binary for worktree retirement, and downloads the pinned one when allowed.
 * Only a caller of `locateSwarmready` reads the disk or the network. A failure is a result, never a
 * throw: the caller must then keep every worktree and must not remove one by other means.
 */
import * as fs from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join } from "node:path";

import pinned from "../../../contracts/swarmready-tools.json" with { type: "json" };
import { messageOf, replaceFile, sha256 } from "../../installer/files.ts";
import { detectTarget, InstallError, isVersion, type Host } from "../../installer/manifest.ts";
import { TRUST, type Trust } from "../../installer/sigstore-anchors.ts";
import { at, list, verifyBundle } from "../../installer/sigstore.ts";

type Asset = { name: string; bytes: number; sha256: string };
export type SwarmreadyPin = {
  version: string;
  tag: string;
  minVersion: string;
  repository: string;
  signerWorkflow: string;
  assets: Record<string, Asset>;
};
export type LocateOptions = {
  /** `manual` answers with an `action:` line, `auto` with a `note:` that does not block. */
  mode: "manual" | "auto";
  env?: NodeJS.ProcessEnv;
  /** Only a test passes `host`, `fetch`, `pin` or `trust`. */
  host?: Host;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  pin?: SwarmreadyPin;
  trust?: Trust;
};
export type Located =
  | {
      ok: true;
      path: string;
      source: "env" | "path" | "cache" | "download";
      /** Only `AO_SWARMREADY_BIN` can name a file of unknown version. */
      unverified?: true;
    }
  | { ok: false; reason: InstallError["reason"]; message: string };

const PACKAGE = "@swarm-ax/swarmready-tools";
const SLSA = "https://slsa.dev/provenance/v1";

type Job = {
  env: NodeJS.ProcessEnv;
  pin: SwarmreadyPin;
  asset?: Asset | undefined;
  options: LocateOptions;
};
/** A step that reads the cache or downloads needs the pinned binary of this host. */
type PinnedJob = Job & { asset: Asset };

function isExecutable(path: string): boolean {
  try {
    fs.accessSync(path, fs.constants.X_OK);
    return fs.statSync(path).isFile();
  } catch {
    return false;
  }
}

function matchesPin(path: string, asset: Asset): boolean {
  return fs.statSync(path).size === asset.bytes && sha256(fs.readFileSync(path)) === asset.sha256;
}

/**
 * The binary has no version command. A version is known for the pinned bytes and for an npm
 * install: the `bin` entry of its `package.json`, one directory below it.
 */
function versionOf(path: string, { pin, asset }: Job): string | undefined {
  if (asset !== undefined && matchesPin(path, asset)) return pin.version;
  try {
    const real = fs.realpathSync(path);
    const root = dirname(dirname(real));
    const found: unknown = JSON.parse(fs.readFileSync(join(root, "package.json"), "utf8"));
    const bin = at(found, "bin");
    const entry = typeof bin === "string" ? bin : at(bin, "swarmready");
    if (typeof entry !== "string" || fs.realpathSync(join(root, entry)) !== real) return undefined;
    const version = at(found, "version");
    return at(found, "name") === PACKAGE && isVersion(version) ? version : undefined;
  } catch {
    return undefined;
  }
}

/** Whether `version` is `minimum` or newer. A prerelease is older than its release. */
function atLeast(version: string, minimum: string): boolean {
  const parts = (text: string) => {
    const [release = "", pre] = text.split("-");
    return [...release.split(".").map(Number), pre === undefined ? 1 : 0];
  };
  const [have, want] = [parts(version), parts(minimum)];
  const differs = have.findIndex((part, index) => part !== want[index]);
  return differs === -1 || (have[differs] ?? 0) > (want[differs] ?? 0);
}

/** The explicit path. An unknown version passes: the user chose the file. */
function explicit(path: string, job: Job): Located {
  if (!isAbsolute(path) || !isExecutable(path))
    throw new InstallError("error", "AO_SWARMREADY_BIN is not an absolute path to an executable");
  const version = versionOf(path, job);
  if (version !== undefined && !atLeast(version, job.pin.minVersion))
    throw new InstallError("skew", `AO_SWARMREADY_BIN is swarmready ${version}`);
  if (version === undefined) return { ok: true, path, source: "env", unverified: true };
  return { ok: true, path, source: "env" };
}

/** The first `swarmready` on `PATH` with a known, recent enough version. */
function onPath(job: Job): string | undefined {
  for (const dir of (job.env.PATH ?? "").split(delimiter).filter((entry) => isAbsolute(entry))) {
    const path = join(dir, "swarmready");
    if (!isExecutable(path)) continue;
    const version = versionOf(path, job);
    if (version !== undefined && atLeast(version, job.pin.minVersion)) return path;
  }
  return undefined;
}

function cacheDir({ env, pin }: Job, target: string): string {
  const xdg = env.XDG_CACHE_HOME ?? "";
  const home = env.HOME ?? homedir();
  const base = isAbsolute(xdg) ? xdg : join(home, ".cache");
  if (!isAbsolute(base)) throw new InstallError("error", "HOME is not an absolute path");
  return join(base, "agent-orchestration", "swarmready", pin.version, target);
}

function isCached(path: string, asset: Asset): boolean {
  const found = fs.lstatSync(path, { throwIfNoEntry: false });
  return (
    found?.isFile() === true &&
    found.uid === process.getuid?.() &&
    (found.mode & 0o777) === 0o755 &&
    matchesPin(path, asset)
  );
}

async function reply(url: string, { options }: Job): Promise<Response> {
  const get = options.fetch ?? fetch;
  try {
    const response = await get(url, { signal: AbortSignal.timeout(300_000) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response;
  } catch (error) {
    throw new InstallError("offline", `Cannot read ${url}: ${messageOf(error)}`);
  }
}

async function download(job: PinnedJob): Promise<Uint8Array> {
  const { pin, asset } = job;
  const url = `https://github.com/${pin.repository}/releases/download/${pin.tag}/${asset.name}`;
  const response = await reply(url, job);
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for await (const chunk of response.body ?? []) {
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

/** The release workflow of the pinned tag must have signed SLSA provenance for these bytes. */
async function checkProvenance(job: PinnedJob): Promise<void> {
  const { pin, asset, options } = job;
  const url = `https://api.github.com/repos/${pin.repository}/attestations/sha256:${asset.sha256}`;
  const response = await reply(url, job);
  const found: unknown = await response.json();
  const signer = `https://github.com/${pin.signerWorkflow}@refs/tags/${pin.tag}`;
  const trust = { ...(options.trust ?? TRUST), signer };
  const signed = list(at(found, "attestations")).some((entry) => {
    try {
      const statement: unknown = JSON.parse(verifyBundle(at(entry, "bundle"), trust).toString());
      return (
        at(statement, "predicateType") === SLSA &&
        list(at(statement, "subject")).some((s) => at(s, "digest", "sha256") === asset.sha256)
      );
    } catch {
      // GitHub also returns its own release attestation, which this trust rejects.
      return false;
    }
  });
  if (!signed) throw new InstallError("provenance", `No trusted attestation for ${asset.name}`);
}

/** The cached binary, or `undefined` when a download is allowed; it throws when one is not. */
function fromCache(job: PinnedJob, target: string): Located | undefined {
  const path = join(cacheDir(job, target), "swarmready");
  if (isCached(path, job.asset)) return { ok: true, path, source: "cache" };
  if (job.env.AO_OFFLINE === "1")
    throw new InstallError("offline", "AO_OFFLINE=1 forbids downloads");
  if (job.env.AO_SWARMREADY_AUTO_INSTALL === "0")
    throw new InstallError("blocked", "AO_SWARMREADY_AUTO_INSTALL=0 forbids downloads");
  return undefined;
}

async function installPinned(job: PinnedJob, target: string): Promise<Located> {
  const dir = cacheDir(job, target);
  const path = join(dir, "swarmready");
  const bytes = await download(job);
  await checkProvenance(job);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const owner = fs.lstatSync(dir);
  if (!owner.isDirectory() || owner.uid !== process.getuid?.())
    throw new InstallError("error", `${dir} is not a directory this user owns`);
  replaceFile(dir, "swarmready", bytes, 0o755);
  return { ok: true, path, source: "download" };
}

/** `AO_SWARMREADY_TARGET` when it names a pinned target of this platform, else the detected one. */
function targetOf(host: Host, pin: SwarmreadyPin, chosen: string): string {
  if (chosen === "") return detectTarget(host);
  const own = `${host.platform}-${host.arch}`;
  const usable = Object.keys(pin.assets).filter((key) => key === own || key.startsWith(`${own}-`));
  if (!usable.includes(chosen))
    throw new InstallError(
      "unsupported",
      `AO_SWARMREADY_TARGET must be one of: ${usable.join(", ")}`,
    );
  return chosen;
}

/** The target of this host and its pinned binary. A host without one is `unsupported`. */
function pinnedFor(
  host: Host,
  pin: SwarmreadyPin,
  env: NodeJS.ProcessEnv,
): { target: string; asset: Asset } {
  const target = targetOf(host, pin, env.AO_SWARMREADY_TARGET ?? "");
  const asset = pin.assets[target];
  if (asset === undefined)
    throw new InstallError("unsupported", `No swarmready binary is pinned for ${target}`);
  return { target, asset };
}

function failure(error: unknown, pin: SwarmreadyPin, mode: LocateOptions["mode"]): Located {
  const reason = error instanceof InstallError ? error.reason : "error";
  const cause = messageOf(error).replaceAll("\n", " ");
  const message =
    mode === "auto"
      ? `note: swarmready is unavailable (${cause}); every worktree is kept`
      : `action: set AO_SWARMREADY_BIN to a swarmready >= ${pin.minVersion} executable from https://github.com/${pin.repository}/releases/tag/${pin.tag}, then rerun (${cause}); every worktree is kept`;
  return { ok: false, reason, message };
}

/** What the libc detection reads; only a test passes another. */
export type HostProbe = {
  /** The bytes of an executable. */
  read: (path: string) => Uint8Array | undefined;
  exists: (path: string) => boolean;
};

const diskProbe: HostProbe = {
  read: (path) => {
    try {
      return fs.readFileSync(path);
    } catch {
      return undefined;
    }
  },
  exists: (path) => fs.existsSync(path),
};

/** The little-endian number of `size` bytes at `offset`; `NaN` past the end. */
function numberAt(bytes: Uint8Array, offset: number, size: number): number {
  if (offset + size > bytes.length) return Number.NaN;
  let value = 0;
  for (let index = size - 1; index >= 0; index -= 1)
    value = value * 256 + (bytes[offset + index] ?? 0);
  return value;
}

/** The loader the `PT_INTERP` segment of a little-endian ELF64 names. */
function interpreterOf(bytes: Uint8Array): string | undefined {
  // The magic, then `ELFCLASS64` and `ELFDATA2LSB`.
  if (numberAt(bytes, 0, 6) !== 0x01_02_46_4c_45_7f) return undefined;
  const table = numberAt(bytes, 32, 8);
  const size = numberAt(bytes, 54, 2);
  const count = numberAt(bytes, 56, 2);
  for (let index = 0; index < count; index += 1) {
    const header = table + index * size;
    if (numberAt(bytes, header, 4) !== 3) continue;
    const start = numberAt(bytes, header + 8, 8);
    const end = start + numberAt(bytes, header + 32, 8);
    if (!(end <= bytes.length)) return undefined;
    return new TextDecoder().decode(bytes.subarray(start, end));
  }
  return undefined;
}

/** Whether the system's own programs run on glibc; `undefined` when none names an interpreter. */
function systemGlibc(probe: HostProbe): boolean | undefined {
  for (const path of ["/bin/sh", "/usr/bin/env"]) {
    const bytes = probe.read(path);
    const loader = bytes === undefined ? "" : (interpreterOf(bytes) ?? "");
    if (loader.includes("/ld-musl-")) return false;
    if (loader.includes("/ld-linux")) return true;
  }
  return undefined;
}

/**
 * The host as `detectTarget` reads it. `process.report` does not compile natively, so the libc is
 * the one `/bin/sh` asks for, which holds outside the FHS and beside a compatibility loader. A
 * static shell names none: then glibc is its FHS loader, unless this is Alpine.
 */
export function swarmreadyHost(
  platform: string = process.platform,
  arch: string = process.arch,
  probe: HostProbe = diskProbe,
): Host {
  if (platform !== "linux") return { platform, arch };
  const loader = arch === "arm64" ? "/lib/ld-linux-aarch64.so.1" : "/lib64/ld-linux-x86-64.so.2";
  const glibc =
    systemGlibc(probe) ?? (!probe.exists("/etc/alpine-release") && probe.exists(loader));
  return { platform, arch, glibc: glibc ? "present" : undefined };
}

/** The binary that needs no network, else the pinned one still to download. */
type Local = { found: Located } | { job: PinnedJob; target: string };

/** `AO_SWARMREADY_BIN`, then `PATH`, then the cache. */
function locateLocally(options: LocateOptions, pin: SwarmreadyPin): Local {
  const env = options.env ?? process.env;
  const host = options.host ?? swarmreadyHost();
  // A wrong explicit target is refused even when a local binary would not need it.
  const target = env.AO_SWARMREADY_TARGET ?? "";
  if (target !== "") targetOf(host, pin, target);
  // A local binary needs no pinned one, so an unsupported host fails only after the local paths.
  let asset: Asset | undefined;
  try {
    asset = pinnedFor(host, pin, env).asset;
  } catch {
    asset = undefined;
  }
  const job = { env, pin, asset, options };
  const chosen = env.AO_SWARMREADY_BIN ?? "";
  if (chosen !== "") return { found: explicit(chosen, job) };
  const found = onPath(job);
  if (found !== undefined) return { found: { ok: true, path: found, source: "path" } };
  const pinnedHost = pinnedFor(host, pin, env);
  const pinnedJob = { env, pin, asset: pinnedHost.asset, options };
  const cache = fromCache(pinnedJob, pinnedHost.target);
  return cache === undefined ? { job: pinnedJob, target: pinnedHost.target } : { found: cache };
}

/** An installed or cached binary only; it never reads the network. */
export function locateInstalled(options: LocateOptions): Located {
  const pin: SwarmreadyPin = options.pin ?? pinned;
  try {
    const local = locateLocally(options, pin);
    if ("found" in local) return local.found;
    throw new InstallError("blocked", "no swarmready is installed and this call never downloads");
  } catch (error) {
    return failure(error, pin, options.mode);
  }
}

/** `AO_SWARMREADY_BIN`, then `PATH`, then the cache, then a download of the pinned release. */
export async function locateSwarmready(options: LocateOptions): Promise<Located> {
  const pin: SwarmreadyPin = options.pin ?? pinned;
  try {
    const local = locateLocally(options, pin);
    if ("found" in local) return local.found;
    return await installPinned(local.job, local.target);
  } catch (error) {
    return failure(error, pin, options.mode);
  }
}

/** Every worktree entry point needs a versioned consumer, including read-only queries. */
export function requireVerified(located: Located, mode: LocateOptions["mode"]): Located {
  if (!located.ok || located.unverified !== true) return located;
  const prefix = mode === "auto" ? "note:" : "action:";
  return {
    ok: false,
    reason: "skew",
    message: `${prefix} AO_SWARMREADY_BIN has no verifiable version; unset it or point it at a released swarmready, then rerun`,
  };
}
