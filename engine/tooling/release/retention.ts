import { readFileSync } from "node:fs";
import process from "node:process";
import { parseArgs } from "node:util";

const CONTENT_TAG = /^engine-src-[0-9a-f]{64}$/u;
const ISO_TIMESTAMP =
  /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2}))?$/u;
const DAY_MS = 86_400_000;
const KEEP_RECENT = 30;
const MIN_AGE_DAYS = 14;

type Release = {
  tag: string;
  publishedAt: string;
  draft: boolean;
  prerelease: boolean;
  isLatest: boolean;
  targetCommitish: string;
};

type Policy = {
  keepRecent?: number;
  minAgeDays?: number;
  protectedTags?: ReadonlySet<string>;
  protectedCommits?: ReadonlySet<string>;
  now: Date;
};

type Protection =
  | "non-content-tag"
  | "draft"
  | "latest"
  | "protected-tag"
  | "protected-commit"
  | "invalid-date";

type Decision<Reason extends string> = Pick<Release, "tag" | "publishedAt"> & { reason: Reason };
type Plan = {
  keep: Decision<Protection | "recent-count" | "min-age">[];
  delete: Decision<"expired">[];
  summary: { total: number; kept: number; deleted: number; protected: number };
};

function publishedTimestamp(value: string): number {
  if (!ISO_TIMESTAMP.test(value)) return NaN;
  const epoch = Date.parse(value);
  const isoDay = /^\d{4}-\d{2}-\d{2}(?=T|$)/u.exec(value)?.[0];
  if (isoDay !== undefined && Number.isFinite(epoch)) {
    const normalized = new Date(isoDay).toISOString().slice(0, 10);
    if (isoDay !== normalized) return NaN;
  }
  return epoch;
}

function normalizeCommitish(value: string): string {
  return value.trim().toLowerCase();
}

function hardProtection(
  release: Release,
  timestamp: number,
  protectedTags: ReadonlySet<string>,
  protectedCommits: ReadonlySet<string>,
): Protection | undefined {
  if (!CONTENT_TAG.test(release.tag)) return "non-content-tag";
  if (release.draft) return "draft";
  if (release.isLatest) return "latest";
  if (protectedTags.has(release.tag)) return "protected-tag";
  if (protectedCommits.has(normalizeCommitish(release.targetCommitish))) return "protected-commit";
  if (!Number.isFinite(timestamp)) return "invalid-date";
  return undefined;
}

function decision<Reason extends string>(
  { tag, publishedAt }: Release,
  reason: Reason,
): Decision<Reason> {
  return { tag, reason, publishedAt };
}

export function planRetention(
  releases: readonly Release[],
  {
    keepRecent = KEEP_RECENT,
    minAgeDays = MIN_AGE_DAYS,
    protectedTags = new Set<string>(),
    protectedCommits = new Set<string>(),
    now,
  }: Policy,
): Plan {
  validateCount(keepRecent, "keep-recent");
  validateCount(minAgeDays, "min-age-days");
  const nowMs = now.getTime();
  if (!Number.isFinite(nowMs)) throw new Error("Invalid --now timestamp");

  const commits = new Set([...protectedCommits].map(normalizeCommitish));
  const keep: Decision<Protection | "recent-count" | "min-age">[] = [];
  const expired: Decision<"expired">[] = [];
  const eligible: { release: Release; timestamp: number }[] = [];
  for (const release of releases) {
    const timestamp = publishedTimestamp(release.publishedAt);
    const reason = hardProtection(release, timestamp, protectedTags, commits);
    if (reason === undefined) eligible.push({ release, timestamp });
    else keep.push(decision(release, reason));
  }
  const protectedCount = keep.length;
  eligible.sort(
    (left, right) =>
      right.timestamp - left.timestamp || right.release.tag.localeCompare(left.release.tag, "en"),
  );
  for (const [index, { release, timestamp }] of eligible.entries()) {
    if (index < keepRecent) keep.push(decision(release, "recent-count"));
    else if (nowMs - timestamp < minAgeDays * DAY_MS) keep.push(decision(release, "min-age"));
    else expired.push(decision(release, "expired"));
  }
  return {
    keep,
    delete: expired,
    summary: {
      total: releases.length,
      kept: keep.length,
      deleted: expired.length,
      protected: protectedCount,
    },
  };
}

function validateCount(count: number, flag: string): number {
  if (!Number.isSafeInteger(count) || count < 0)
    throw new Error(`--${flag} must be a non-negative integer`);
  return count;
}

function countOption(value: string | undefined, fallback: number, flag: string): number {
  if (value === undefined) return fallback;
  return validateCount(/^\d+$/u.test(value) ? Number(value) : NaN, flag);
}

function readJson(path: string, flag: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(`--${flag}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function isRelease(value: unknown): value is Release {
  return (
    typeof value === "object" &&
    value !== null &&
    "tag" in value &&
    typeof value.tag === "string" &&
    value.tag.trim() !== "" &&
    "publishedAt" in value &&
    typeof value.publishedAt === "string" &&
    "draft" in value &&
    typeof value.draft === "boolean" &&
    "prerelease" in value &&
    typeof value.prerelease === "boolean" &&
    "isLatest" in value &&
    typeof value.isLatest === "boolean" &&
    "targetCommitish" in value &&
    typeof value.targetCommitish === "string" &&
    value.targetCommitish.trim() !== ""
  );
}

function readReleases(path: string): Release[] {
  const releases = readJson(path, "releases");
  if (!Array.isArray(releases) || !releases.every(isRelease))
    throw new Error("--releases must contain an array of release entries");
  if (new Set(releases.map(({ tag }) => tag)).size !== releases.length)
    throw new Error("--releases contains duplicate tags");
  return releases;
}

function readProtected(path: string | undefined, flag: string): ReadonlySet<string> {
  if (path === undefined) return new Set();
  const values = readJson(path, flag);
  if (
    !Array.isArray(values) ||
    !values.every((value) => typeof value === "string" && value.trim() !== "")
  )
    throw new Error(`--${flag} must contain an array of non-empty strings`);
  return new Set(values);
}

function main(args: string[]): void {
  const { values } = parseArgs({
    args,
    options: {
      releases: { type: "string" },
      "protected-commits": { type: "string" },
      "protected-tags": { type: "string" },
      now: { type: "string" },
      "keep-recent": { type: "string" },
      "min-age-days": { type: "string" },
    },
  });
  if (values.releases === undefined || values.releases === "")
    throw new Error("--releases is required");
  const now = values.now;
  if (now !== undefined && !ISO_TIMESTAMP.test(now))
    throw new Error("--now must be an ISO timestamp");
  const plan = planRetention(readReleases(values.releases), {
    keepRecent: countOption(values["keep-recent"], KEEP_RECENT, "keep-recent"),
    minAgeDays: countOption(values["min-age-days"], MIN_AGE_DAYS, "min-age-days"),
    protectedCommits: readProtected(values["protected-commits"], "protected-commits"),
    protectedTags: readProtected(values["protected-tags"], "protected-tags"),
    now: now === undefined ? new Date() : new Date(publishedTimestamp(now)),
  });
  console.log(JSON.stringify(plan, null, 2));
}

if (import.meta.main) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
