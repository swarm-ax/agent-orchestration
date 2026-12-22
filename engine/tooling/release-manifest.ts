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
  "usage: node tooling/release-manifest.ts <version> <source_tree> <release url> <output dir> <target>=<binary>...";
const ASSET_NAME = /^[0-9A-Za-z][0-9A-Za-z._-]*$/u;

type Release = {
  version: string;
  sourceTree: string;
  /** Where the assets are published; ends in `/engine-v<version>`, as `AO_RELEASE_BASE_URL` expects. */
  baseUrl: string;
  /** The built executable of every published target. */
  binaries: ReadonlyMap<string, string>;
};

/** The `manifest.json` and `engine.txt` of a release, checked with the parsers of the installer. */
export function releaseFiles({ version, sourceTree, baseUrl, binaries }: Release): {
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
    const path = binaries.get(target) ?? "";
    const name = basename(path);
    if (!ASSET_NAME.test(name) || names.has(name))
      throw new Error(`${path}: the file name of ${target} is not a unique, plain asset name`);
    names.add(name);
    const content = readFileSync(path);
    const url = `${baseUrl}/${name}`;
    assets[target] = { url, sha256: sha256(content), bytes: content.length };
  }
  const document = { engine_version: version, release_tag: tag, source_tree: sourceTree, assets };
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
  const [version = "", sourceTree = "", baseUrl = "", out = "", ...pairs] = args;
  const binaries = new Map<string, string>();
  for (const pair of pairs) {
    const split = pair.indexOf("=");
    const target = pair.slice(0, split);
    if (split < 1 || binaries.has(target)) throw new Error(`Invalid argument ${pair}\n${USAGE}`);
    binaries.set(target, pair.slice(split + 1));
  }
  if (out === "" || pairs.length === 0) throw new Error(USAGE);
  const { manifest, pins } = releaseFiles({ version, sourceTree, baseUrl, binaries });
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
