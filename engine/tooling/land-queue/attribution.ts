import type { FailurePaths } from "./failure-paths.ts";

/** parentNumbers contains direct in-batch stack dependencies, including multiple parents. */
export type PullFiles = {
  number: number;
  files: ReadonlySet<string>;
  parentNumbers?: readonly number[];
};
export type Attribution =
  | { suspects: number[]; reason: null }
  | { suspects: []; reason: "ambiguous" | "no-match" | "all-suspect" };
export type AttributedBisect =
  | { left: PullFiles[]; right: PullFiles[]; reason: null }
  | { left: null; right: null; reason: "ambiguous" | "no-match" | "all-suspect" | "depth-bound" };

type Matcher = (file: string) => boolean;

// Empty means no pull matched; null means one matcher fits several pulls.
function matchPulls(matchers: readonly Matcher[], pulls: readonly PullFiles[]): Set<number> | null {
  const suspects = new Set<number>();
  for (const matcher of matchers) {
    const matching = pulls.filter((pull) => [...pull.files].some(matcher));
    if (matching.length > 1) return null;
    if (matching[0]) suspects.add(matching[0].number);
  }
  return suspects;
}

const SHARED_DIRECTORIES = new Set([
  "fixtures",
  "test-fixtures",
  "process-fixtures",
  "shared",
  "helpers",
  "common",
  "utils",
]);

// Shallow or shared directories such as engine/src/ or fixtures/ say nothing about a module.
function moduleDirectories(files: ReadonlySet<string>): string[] {
  const directories = [...files].map((file) => file.split("/").slice(0, -1));
  const modules = directories.filter(
    (parts) => parts.length >= 3 && !parts.some((part) => SHARED_DIRECTORIES.has(part)),
  );
  return [...new Set(modules.map((parts) => `${parts.join("/")}/`))];
}

// Each level runs only when every earlier one matched no pull.
function directSuspects(paths: FailurePaths, pulls: readonly PullFiles[]): Set<number> | null {
  const failures = new Set([...paths.primary, ...paths.secondary]);
  const levels: (() => Matcher[])[] = [
    () => [...failures].map((path) => (file) => file === path),
    () => moduleDirectories(failures).map((directory) => (file) => file.startsWith(directory)),
    () => (paths.commandHints?.() ?? []).map((group) => (file) => group.includes(file)),
  ];
  for (const level of levels) {
    const suspects = matchPulls(level(), pulls);
    if (suspects === null || suspects.size > 0) return suspects;
  }
  return new Set();
}

export function attributeFailure(paths: FailurePaths, pulls: readonly PullFiles[]): Attribution {
  if (paths.ambiguous || new Set(pulls.map((pull) => pull.number)).size !== pulls.length)
    return { suspects: [], reason: "ambiguous" };
  const suspects = directSuspects(paths, pulls);
  if (suspects === null) return { suspects: [], reason: "ambiguous" };
  if (suspects.size === 0) return { suspects: [], reason: "no-match" };
  // Descendants must follow a suspect parent; ancestors may remain in the left lane.
  let changed = true;
  while (changed) {
    changed = false;
    for (const pull of pulls) {
      if (
        !suspects.has(pull.number) &&
        pull.parentNumbers?.some((number) => suspects.has(number)) === true
      ) {
        suspects.add(pull.number);
        changed = true;
      }
    }
  }
  if (suspects.size === pulls.length) return { suspects: [], reason: "all-suspect" };
  return {
    suspects: pulls.filter((pull) => suspects.has(pull.number)).map((pull) => pull.number),
    reason: null,
  };
}

/** A partition hint only. The caller must validate subset tips and run the normal CI proof. */
export function planAttributedBisect(
  paths: FailurePaths,
  pulls: readonly PullFiles[],
  depth: number,
  maxBisectDepth = 5,
): AttributedBisect {
  if (
    !Number.isSafeInteger(depth) ||
    depth < 0 ||
    !Number.isSafeInteger(maxBisectDepth) ||
    maxBisectDepth < 1
  )
    throw new RangeError("invalid bisect depth");
  const attribution = attributeFailure(paths, pulls);
  if (attribution.reason !== null) return { left: null, right: null, reason: attribution.reason };
  const suspects = new Set(attribution.suspects);
  const left = pulls.filter((pull) => !suspects.has(pull.number));
  const right = pulls.filter((pull) => suspects.has(pull.number));
  if (
    depth >= maxBisectDepth ||
    Math.max(left.length, right.length) > 2 ** (maxBisectDepth - depth - 1)
  )
    return { left: null, right: null, reason: "depth-bound" };
  return { left, right, reason: null };
}
