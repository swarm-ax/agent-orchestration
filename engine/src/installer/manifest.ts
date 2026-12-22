import { pythonRegex } from "../parity/regex.ts";

const LINUX = ["linux-x64-gnu", "linux-x64-musl", "linux-arm64-gnu", "linux-arm64-musl"];
const TARGETS: readonly string[] = [...LINUX, "darwin-arm64"];
export type Host = { platform: string; arch: string; glibc?: string | undefined };
export type Asset = { url: string; sha256: string; bytes: number };
export type Manifest = {
  version: string;
  sourceTree: string;
  provenance: string | undefined;
  assets: ReadonlyMap<string, Asset>;
};
const REASONS = [
  "blocked",
  "error",
  "lock_busy",
  "offline",
  "pin_mismatch",
  "provenance",
  "sandbox",
  "sha_mismatch",
  "skew",
  "unsupported",
] as const;
export type Reason = (typeof REASONS)[number];

export class InstallError extends Error {
  readonly reason: Reason;
  constructor(reason: Reason, message: string) {
    super(message);
    this.reason = reason;
  }
}

const NUMBER = "(?:0|[1-9][0-9]{0,8})";
const PRERELEASE = "(?:-[0-9A-Za-z]{1,16}(?:\\.[0-9A-Za-z]{1,16}){0,2})?";
const VERSION = pythonRegex(`\\A${NUMBER}\\.${NUMBER}\\.${NUMBER}${PRERELEASE}\\Z`);
const SHA256 = pythonRegex("\\A[0-9a-f]{64}\\Z");
const GIT_TREE = pythonRegex("\\A(?:[0-9a-f]{40}|[0-9a-f]{64})\\Z");
const PROVENANCE = pythonRegex("\\A[!-~]{1,512}\\Z");
const TRAILING_SLASHES = pythonRegex("/+\\Z");
const MAX_BYTES = 256 * 1024 * 1024;

const matches = (value: unknown, pattern: RegExp): value is string =>
  typeof value === "string" && pattern.test(value);
export const isVersion = (value: unknown): value is string => matches(value, VERSION);
export const isSha256 = (value: unknown): value is string => matches(value, SHA256);
export const isTarget = (value: unknown): value is string => TARGETS.some((name) => name === value);
export const isReason = (value: unknown): value is Reason => REASONS.some((name) => name === value);

function invalid(field: string): never {
  throw new InstallError("error", `Invalid manifest field: ${field}`);
}

function record(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return invalid(field);
  return value as Record<string, unknown>;
}

function text(value: unknown, field: string, pattern: RegExp): string {
  return matches(value, pattern) ? value : invalid(field);
}

function parseAsset(value: unknown, field: string): Asset {
  const { url, sha256, bytes } = record(value, field);
  const parsed = typeof url === "string" ? URL.parse(url) : null;
  if (parsed?.protocol !== "https:" || parsed.username + parsed.password !== "")
    return invalid(`${field}.url`);
  if (typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes < 1 || bytes > MAX_BYTES)
    return invalid(`${field}.bytes`);
  return { url: parsed.href, sha256: text(sha256, `${field}.sha256`, SHA256), bytes };
}
export function parseManifest(value: unknown): Manifest {
  const raw = record(value, "document");
  const version = text(raw.engine_version, "engine_version", VERSION);
  if (raw.release_tag !== `engine-v${version}`) return invalid("release_tag");
  const assets = new Map<string, Asset>();
  for (const [target, asset] of Object.entries(record(raw.assets, "assets"))) {
    if (!TARGETS.includes(target)) return invalid(`assets.${target}`);
    assets.set(target, parseAsset(asset, `assets.${target}`));
  }
  const sourceTree = text(raw.source_tree, "source_tree", GIT_TREE);
  const provenance =
    raw.provenance === undefined ? undefined : text(raw.provenance, "provenance", PROVENANCE);
  return { version, sourceTree, provenance, assets };
}

/** `https`, or `http` on a loopback host where the caller allows it; never with credentials. */
export function isAllowedUrl(url: URL, loopback: boolean): boolean {
  if (url.username !== "" || url.password !== "") return false;
  if (url.protocol === "https:") return true;
  const local = ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname);
  return loopback && url.protocol === "http:" && local;
}

/** The pinned URL, or the same file on the `AO_RELEASE_BASE_URL` mirror: `<base>/<tag>/<name>`. */
export function assetUrl(asset: Asset, version: string, base: string | undefined): string {
  if (base === undefined || base === "") return asset.url;
  const mirror = URL.parse(base);
  if (
    mirror === null ||
    !isAllowedUrl(mirror, true) ||
    mirror.href !== mirror.origin + mirror.pathname
  )
    throw new InstallError(
      "error",
      "AO_RELEASE_BASE_URL is not an https URL without credentials, query or fragment",
    );
  const { pathname } = new URL(asset.url);
  const name = pathname.slice(pathname.lastIndexOf("/") + 1);
  return `${mirror.href.replace(TRAILING_SLASHES, "")}/engine-v${version}/${name}`;
}

export function hostInfo(): Host {
  const { platform, arch } = process;
  if (platform !== "linux") return { platform, arch };
  const report = process.report.getReport() as { header?: { glibcVersionRuntime?: string } };
  return { platform, arch, glibc: report.header?.glibcVersionRuntime };
}

export function detectTarget({ platform, arch, glibc }: Host): string {
  if (platform === "win32")
    throw new InstallError(
      "unsupported",
      "Windows is not supported; supported platforms are Linux and macOS",
    );
  const libc = (glibc ?? "") === "" ? "-musl" : "-gnu";
  const target = `${platform}-${arch}${platform === "linux" ? libc : ""}`;
  if (TARGETS.includes(target)) return target;
  throw new InstallError("unsupported", `No native binary is published for ${target}`);
}
