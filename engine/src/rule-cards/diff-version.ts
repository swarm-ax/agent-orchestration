import { pythonRegex } from "../parity/regex.ts";
import { atxSections, characterBudget, estimateTokens } from "./cards.ts";

export const DEFAULT_DIFF_MAX_TOKENS = 400;

export type VersionDiffOptions = { maxTokens?: number };
export type VersionEntry = { version: string; bullets: string[] };
export type VersionDiff = {
  fromVersion: string;
  toVersion: string;
  versions: VersionEntry[];
  markdown: string;
  estTokens: number;
  omittedVersions: number;
};

export class VersionRangeError extends RangeError {
  override name = "VersionRangeError";
}

type Semver = { core: [string, string, string]; prerelease: string[] };
const SEMVER = pythonRegex(
  String.raw`^v?(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$`,
);
const NUMERIC = pythonRegex(String.raw`^[0-9]+$`);

function parseSemver(version: string): Semver {
  const match = SEMVER.exec(version);
  if (!match || match[0] !== version) {
    throw new VersionRangeError(`Invalid semantic version: ${JSON.stringify(version)}`);
  }
  const [, major = "", minor = "", patch = "", pre] = match;
  const prerelease = pre?.split(".") ?? [];
  if (prerelease.some((part) => pythonRegex(String.raw`^0[0-9]+$`).test(part))) {
    throw new VersionRangeError(`Invalid semantic version: ${JSON.stringify(version)}`);
  }
  return { core: [major, minor, patch], prerelease };
}

function compareNumberText(left: string, right: string): number {
  return left.length - right.length || (left < right ? -1 : Number(left > right));
}

function compareIdentifier(left: string, right: string): number {
  const leftNumeric = NUMERIC.test(left);
  const rightNumeric = NUMERIC.test(right);
  if (leftNumeric !== rightNumeric) return leftNumeric ? -1 : 1;
  if (leftNumeric) return compareNumberText(left, right);
  return left < right ? -1 : Number(left > right);
}

function compareVersions(left: Semver, right: Semver): number {
  const [major, minor, patch] = left.core;
  const coreOrder =
    compareNumberText(major, right.core[0]) ||
    compareNumberText(minor, right.core[1]) ||
    compareNumberText(patch, right.core[2]);
  if (coreOrder !== 0) return Math.sign(coreOrder);

  const leftPre = left.prerelease;
  const rightPre = right.prerelease;
  if (leftPre.length === 0 || rightPre.length === 0) {
    return Math.sign(rightPre.length - leftPre.length);
  }
  for (const [index, part] of leftPre.entries()) {
    const other = rightPre[index];
    if (other === undefined) return 1;
    const order = compareIdentifier(part, other);
    if (order !== 0) return Math.sign(order);
  }
  return Math.sign(leftPre.length - rightPre.length);
}

export function compareSemver(left: string, right: string): number {
  return compareVersions(parseSemver(left), parseSemver(right));
}

function changeBullets(lines: readonly string[]): string[] {
  const bullets: string[] = [];
  let active: string[] = [];
  for (const line of lines) {
    const [, bullet] = pythonRegex(String.raw`^ {0,3}[-*+]\s+(.+)$`).exec(line) ?? [];
    if (bullet === undefined && pythonRegex(String.raw`^\s+\S`).test(line) && active.length > 0) {
      active.push(line.trim());
      continue;
    }
    if (active.length > 0) bullets.push(active.join(" "));
    active = bullet === undefined ? [] : [bullet.trim()];
  }
  if (active.length > 0) bullets.push(active.join(" "));
  return bullets;
}

export function diffVersions(
  changelogMarkdown: string,
  fromVersion: string,
  toVersion: string,
  options: VersionDiffOptions = {},
): VersionDiff {
  const from = parseSemver(fromVersion);
  const to = parseSemver(toVersion);
  if (compareVersions(from, to) > 0) {
    throw new VersionRangeError(`Version range is inverted: ${fromVersion} > ${toVersion}`);
  }

  const maxChars = characterBudget(options.maxTokens ?? DEFAULT_DIFF_MAX_TOKENS);
  const matched: { entry: VersionEntry; semver: Semver }[] = [];
  for (const { heading, lines } of atxSections(changelogMarkdown, 2)) {
    if (!pythonRegex(String.raw`^v?[0-9]`).test(heading)) continue;
    const semver = parseSemver(heading);
    if (compareVersions(semver, from) > 0 && compareVersions(semver, to) <= 0) {
      const version = heading.replace(pythonRegex(String.raw`^v`), "");
      matched.push({ entry: { version, bullets: changeBullets(lines) }, semver });
    }
  }
  matched.sort((left, right) => compareVersions(right.semver, left.semver));

  const versions: VersionEntry[] = [];
  let markdown = "";
  for (const { entry } of matched) {
    const details = entry.bullets.map((bullet) => `  - ${bullet}`);
    const block = [`- **${entry.version}**`, ...details].join("\n").toWellFormed();
    const separator = markdown ? "\n" : "";
    if (markdown.length + separator.length + block.length > maxChars) break;
    markdown += separator + block;
    versions.push(entry);
  }
  return {
    fromVersion,
    toVersion,
    versions,
    markdown,
    estTokens: estimateTokens(markdown),
    omittedVersions: matched.length - versions.length,
  };
}
