import { lstatSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import process from "node:process";

import { sha256 } from "../../src/installer/files.ts";
import { TARGETS } from "../release-manifest.ts";

const NODE_NAME = "agent-orchestration-node.mjs";

type ContentRelease = {
  sourceHash: string;
  headSha: string;
  mergeGroupRunId: string;
  baseUrl: string;
  binaries: readonly { target: string; path: string }[];
  node: string;
};

export function contentManifest({
  sourceHash,
  headSha,
  mergeGroupRunId,
  baseUrl,
  binaries,
  node,
}: ContentRelease): string {
  if (typeof sourceHash !== "string" || !/^[0-9a-f]{64}$/u.test(sourceHash))
    throw new Error("Invalid source hash");
  if (typeof headSha !== "string" || !/^[0-9a-f]{40}$/u.test(headSha))
    throw new Error("Invalid head SHA");
  if (typeof mergeGroupRunId !== "string" || !/^[1-9][0-9]*$/u.test(mergeGroupRunId))
    throw new Error("Invalid merge group run ID");
  const tag = `engine-src-${sourceHash}`;
  const url = URL.parse(baseUrl);
  if (
    url?.protocol !== "https:" ||
    url.href !== baseUrl ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !url.pathname.endsWith(`/${tag}`) ||
    !baseUrl.endsWith(`/${tag}`)
  )
    throw new Error(`Expected a canonical HTTPS download URL ending in /${tag}`);

  const paths = new Map(binaries.map(({ target, path }) => [target, path]));
  if (
    paths.size !== binaries.length ||
    paths.size !== TARGETS.length ||
    !TARGETS.every((target) => paths.has(target))
  )
    throw new Error(`Expected exactly one binary for each of ${TARGETS.join(", ")}`);
  if (basename(node) !== NODE_NAME) throw new Error(`Expected ${NODE_NAME}`);

  const names = new Set(["manifest.json"]);
  function asset(path: string) {
    const name = basename(path);
    if (!/^[0-9A-Za-z][0-9A-Za-z._-]*$/u.test(name) || names.has(name))
      throw new Error(`Invalid or duplicate asset name: ${name}`);
    names.add(name);
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size < 1 || stat.size > 256 * 1024 * 1024)
      throw new Error(`Expected a nonempty regular file up to 256 MiB: ${name}`);
    const content = readFileSync(path);
    if (content.length !== stat.size) throw new Error(`Asset changed: ${name}`);
    return { url: `${baseUrl}/${name}`, sha256: sha256(content), bytes: content.length };
  }

  const manifest = {
    schema: 2,
    release_tag: tag,
    source_hash: sourceHash,
    head_sha: headSha,
    merge_group_run_id: mergeGroupRunId,
    assets: Object.fromEntries(TARGETS.map((target) => [target, asset(paths.get(target) ?? "")])),
    node: asset(node),
  };
  return JSON.stringify(manifest, null, 2) + "\n";
}

if (import.meta.main) {
  const [sourceHash = "", headSha = "", mergeGroupRunId = "", baseUrl = "", dir = ""] =
    process.argv.slice(2);
  if (!dir || process.argv.length !== 7)
    throw new Error(
      "Expected <source hash> <head SHA> <merge group run ID> <download URL> <asset directory>",
    );
  const manifest = contentManifest({
    sourceHash,
    headSha,
    mergeGroupRunId,
    baseUrl,
    binaries: TARGETS.map((target) => ({
      target,
      path: join(dir, `agent-orchestration-${target}`),
    })),
    node: join(dir, NODE_NAME),
  });
  writeFileSync(join(dir, "manifest.json"), manifest, { flag: "wx" });
}
