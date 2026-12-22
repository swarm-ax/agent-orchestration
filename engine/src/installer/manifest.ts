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
export type Reason =
  | "blocked"
  | "error"
  | "lock_busy"
  | "offline"
  | "provenance"
  | "sandbox"
  | "sha_mismatch"
  | "skew"
  | "unsupported";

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
const MAX_BYTES = 256 * 1024 * 1024;

export const isVersion = (value: string): boolean => VERSION.test(value);

function invalid(field: string): never {
  throw new InstallError("error", `Invalid manifest field: ${field}`);
}

function record(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return invalid(field);
  return value as Record<string, unknown>;
}

function text(value: unknown, field: string, pattern: RegExp): string {
  return typeof value === "string" && pattern.test(value) ? value : invalid(field);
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
