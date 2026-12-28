import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { sha256 } from "../src/installer/files.ts";
import { parseManifest } from "../src/installer/manifest.ts";
import { checkPin } from "../src/installer/pin.ts";

const PACKAGES = JSON.parse(
  readFileSync(new URL("../npm/packages.json", import.meta.url), "utf8"),
) as { wrapper: { name: string }; platforms: { name: string }[] };
/** A test of `manifest.ts` keeps this list equal to the targets that the installer accepts. */
export const TARGETS = PACKAGES.platforms.map(({ name }) =>
  name.slice(PACKAGES.wrapper.name.length + 1),
);
const USAGE =
  "usage: node tooling/release-manifest.ts <version> <source_tree|sha256:source_hash> <release url> <output dir> [--node <bundle>] <target>=<binary>...";
const ASSET_NAME = /^[0-9A-Za-z][0-9A-Za-z._-]*$/u;
const MAX_BYTES = 256 * 1024 * 1024;

type Release = {
  version: string;

  /** Where the assets are published; ends in `/engine-v<version>`, as `AO_RELEASE_BASE_URL` expects. */
  baseUrl: string;
  /** The built executable of every published target. */
  binaries: ReadonlyMap<string, string>;
  node?: string | undefined;
} & ({ sourceTree: string; sourceHash?: never } | { sourceHash: string; sourceTree?: never });

function assetEntry(
  label: string,
  path: string,
  baseUrl: string,
  names: Set<string>,
): { url: string; sha256: string; bytes: number } {
  const name = basename(path);
  if (!ASSET_NAME.test(name) || names.has(name))
    throw new Error(`${path}: the file name of ${label} is not a unique, plain asset name`);
  names.add(name);
  const content = readFileSync(path);
  return { url: `${baseUrl}/${name}`, sha256: sha256(content), bytes: content.length };
}

/** The `manifest.json` and `engine.txt` of a release, checked with the parsers of the installer. */
export function releaseFiles({
  version,
  sourceTree,
  sourceHash,
  baseUrl,
  binaries,
  node,
}: Release): {
  manifest: string;
  pins: string;
} {
  const tag = `engine-v${version}`;
  if (!baseUrl.endsWith(`/${tag}`)) throw new Error(`The release URL must end in /${tag}`);
  const unknown = [...binaries.keys()].filter((target) => !TARGETS.includes(target));
  const missing = TARGETS.filter((target) => !binaries.has(target));
  if (unknown.length + missing.length > 0)
    throw new Error(`Unknown targets: [${unknown.join()}]; missing targets: [${missing.join()}]`);
  const names = new Set<string>();
  const assets: Record<string, { url: string; sha256: string; bytes: number }> = {};
  for (const target of TARGETS) {
    assets[target] = assetEntry(target, binaries.get(target) ?? "", baseUrl, names);
  }
  const nodeAsset = node === undefined ? undefined : assetEntry("node", node, baseUrl, names);
  if (nodeAsset !== undefined) {
    const parsedUrl = URL.parse(nodeAsset.url);
    if (
      parsedUrl?.protocol !== "https:" ||
      parsedUrl.username + parsedUrl.password !== "" ||
      parsedUrl.href !== nodeAsset.url
    )
      throw new Error(`Invalid manifest field: node.url`);
    if (nodeAsset.bytes < 1 || nodeAsset.bytes > MAX_BYTES)
      throw new Error(`Invalid manifest field: node.bytes`);
  }
  const document = {
    engine_version: version,
    release_tag: tag,
    ...(sourceHash === undefined
      ? { source_tree: sourceTree }
      : { schema: 2, source_hash: sourceHash }),
    assets,
    ...(nodeAsset === undefined ? {} : { node: nodeAsset }),
  };
  const manifest = JSON.stringify(document, null, 2) + "\n";
  const pins = Object.entries(assets)
    .map(([target, asset]) => `${version} ${target} ${asset.sha256}\n`)
    .join("");
  for (const [target, asset] of parseManifest(JSON.parse(manifest)).assets) {
    if (asset.url !== assets[target]?.url) throw new Error(`Not a canonical URL: ${baseUrl}`);
    checkPin(pins, version, target, asset.sha256);
  }
  return { manifest, pins };
}

function main(args: string[]): void {
  const [version = "", source = "", baseUrl = "", out = "", ...rest] = args;
  let node: string | undefined;
  const binaries = new Map<string, string>();
  for (let index = 0; index < rest.length; index++) {
    const item = rest[index] ?? "";
    if (item === "--node") {
      const value = rest[++index] ?? "";
      if (value === "" || node !== undefined) throw new Error(`Invalid argument ${item}\n${USAGE}`);
      node = value;
      continue;
    }
    const split = item.indexOf("=");
    const target = item.slice(0, split);
    if (split < 1 || binaries.has(target)) throw new Error(`Invalid argument ${item}\n${USAGE}`);
    binaries.set(target, item.slice(split + 1));
  }
  if (out === "" || binaries.size === 0) throw new Error(USAGE);
  const { manifest, pins } = releaseFiles({
    version,
    ...(source.startsWith("sha256:")
      ? { sourceHash: source.slice("sha256:".length) }
      : { sourceTree: source }),
    baseUrl,
    binaries,
    node,
  });
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, "manifest.json"), manifest);
  writeFileSync(join(out, "engine.txt"), pins);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
