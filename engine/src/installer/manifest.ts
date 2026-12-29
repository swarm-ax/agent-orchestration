import { pythonRegex } from "../parity/regex.ts";
import { InstallError, SHA256, TARGETS, VERSION, matches } from "./fields.ts";

export { InstallError, isSha256, isTarget, isVersion } from "./fields.ts";

export type Host = { platform: string; arch: string; glibc?: string | undefined };
export type Asset = { url: string; sha256: string; bytes: number };
export type Manifest = {
  version: string;
  sourceTree: string | undefined;
  sourceHash: string | undefined;
  provenance: string | undefined;
  assets: ReadonlyMap<string, Asset>;
};
export type ContentManifest = {
  sourceHash: string;
  assets: ReadonlyMap<string, Asset>;
  /** The Node bundle, for hosts and calls that cannot use a binary. */
  node: Asset;
};
const GIT_TREE = pythonRegex("\\A(?:[0-9a-f]{40}|[0-9a-f]{64})\\Z");
const PROVENANCE = pythonRegex("\\A[!-~]{1,512}\\Z");
const TRAILING_SLASHES = pythonRegex("/+\\Z");
const MAX_BYTES = 256 * 1024 * 1024;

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
  if (typeof url !== "string") return invalid(`${field}.url`);
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return invalid(`${field}.url`);
  }
  if (parsed.protocol !== "https:" || parsed.username + parsed.password !== "")
    return invalid(`${field}.url`);
  if (typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes < 1 || bytes > MAX_BYTES)
    return invalid(`${field}.bytes`);
  return { url: parsed.href, sha256: text(sha256, `${field}.sha256`, SHA256), bytes };
}

function parseAssets(value: unknown): ReadonlyMap<string, Asset> {
  const assets = new Map<string, Asset>();
  for (const [target, asset] of Object.entries(record(value, "assets"))) {
    if (!TARGETS.includes(target)) return invalid(`assets.${target}`);
    assets.set(target, parseAsset(asset, `assets.${target}`));
  }
  return assets;
}

/** The manifest of an `engine-src-<source_hash>` release: every target and the Node bundle, each at its own URL there. */
export function parseContentManifest(value: unknown, downloads: string): ContentManifest {
  const raw = record(value, "document");
  if (raw.schema !== 2) return invalid("schema");
  const sourceHash = text(raw.source_hash, "source_hash", SHA256);
  const tag = `engine-src-${sourceHash}`;
  if (raw.release_tag !== tag) return invalid("release_tag");
  const assets = parseAssets(raw.assets);
  for (const target of TARGETS) {
    const asset = assets.get(target);
    if (asset === undefined) return invalid(`assets.${target}`);
    if (asset.url !== `${downloads}/${tag}/agent-orchestration-${target}`)
      return invalid(`assets.${target}.url`);
  }
  const node = parseAsset(raw.node, "node");
  if (node.url !== `${downloads}/${tag}/agent-orchestration-node.mjs`) return invalid("node.url");
  return { sourceHash, assets, node };
}

export function parseManifest(value: unknown): Manifest {
  const raw = record(value, "document");
  const version = text(raw.engine_version, "engine_version", VERSION);
  if (raw.release_tag !== `engine-v${version}`) return invalid("release_tag");
  const assets = parseAssets(raw.assets);
  const sealed = raw.schema === 2;
  if (!sealed && raw.schema !== undefined && raw.schema !== 1) return invalid("schema");
  if (sealed && raw.source_tree !== undefined) return invalid("source_tree");
  if (!sealed && raw.source_hash !== undefined) return invalid("source_hash");
  const sourceHash = sealed ? text(raw.source_hash, "source_hash", SHA256) : undefined;
  const sourceTree = sealed ? undefined : text(raw.source_tree, "source_tree", GIT_TREE);
  const provenance =
    raw.provenance === undefined ? undefined : text(raw.provenance, "provenance", PROVENANCE);
  return { version, sourceTree, sourceHash, provenance, assets };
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
