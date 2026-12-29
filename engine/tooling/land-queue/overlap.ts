import { cascadeDescendants, withAncestors } from "./admission.ts";
import type { CliDeps } from "./cli.ts";
import { siblingTestCommands } from "./command-hints.ts";
import { git, isSha, redact } from "./git-ops.ts";
import type { OverlapPull } from "./github.ts";
import { staleMainAdvice } from "./stale-main.ts";
import type { QueueWal } from "./state.ts";
import { DEFAULT_CONFIG } from "./types.ts";

const { landLabel, urgentLabel } = DEFAULT_CONFIG;
const CLI = "node engine/tooling/land-queue/cli.ts";

function changedPaths(pull: OverlapPull, cwd: string) {
  const { files, changedFiles, baseSha, headSha } = pull;
  const paths = new Set(files?.nodes.map(({ path }) => path));
  const renames = files?.nodes.filter(({ changeType }) => changeType === "RENAMED") ?? [];
  let incomplete = files === null || files.pageInfo.hasNextPage || paths.size !== changedFiles;
  try {
    if (renames.length && isSha(baseSha) && isSha(headSha)) {
      // GraphQL only gives the destination. Resolve old paths against the same base and head.
      const diff = ["diff", "--name-status", "-z", "-M", "--diff-filter=R"];
      const changes = git(cwd, [...diff, `${baseSha}...${headSha}`]).split("\0");
      const pending = new Set(renames.map(({ path }) => path));
      for (let i = 0; i + 2 < changes.length; i += 3)
        if (pending.delete(changes[i + 2] ?? "")) paths.add(changes[i + 1] ?? "");
      incomplete ||= pending.size > 0;
    } else if (renames.length) incomplete = true;
  } catch {
    incomplete = true;
  }
  return { paths, incomplete };
}

function findings(
  pulls: OverlapPull[],
  number: number,
  head: string,
  wal: QueueWal | null | undefined,
  cwd: string,
) {
  const active =
    wal?.version === 2 ? wal.probes.flatMap((probe) => probe.pulls) : (wal?.pulls ?? []);
  const stack = pulls.map((pull) => {
    const slot = active.find(
      (item) => item.number === pull.number && item.headSha === pull.headSha,
    );
    const rank = slot
      ? 0
      : pull.labels.nodes.some(({ name }) => [landLabel, urgentLabel].includes(name.toLowerCase()))
        ? 1
        : 2;
    return { ...pull, baseRef: slot?.originalBase ?? pull.baseRef, rank };
  });
  const target = stack.find((pull) => pull.number === number);
  if (target?.headSha !== head) throw new Error("requested head changed or PR is no longer open");
  const related = new Set([
    ...withAncestors([target], stack).map((pull) => pull.number),
    ...cascadeDescendants([number], stack).map((pull) => pull.number),
  ]);
  const ours = changedPaths(target, cwd);
  const incomplete = new Set(ours.incomplete ? [number] : []);
  const matches = stack
    .filter((pull) => !related.has(pull.number))
    .toSorted((a, b) => a.rank - b.rank || a.number - b.number)
    .flatMap((pull) => {
      const { paths, incomplete: partial } = changedPaths(pull, cwd);
      if (partial || pull.labels.pageInfo.hasNextPage) incomplete.add(pull.number);
      const exact = [...ours.paths.intersection(paths)].sort();
      const siblings = siblingTestCommands(ours.paths, paths);
      const reasons = [
        ...(exact.length ? [`exact: ${exact.join(", ")}`] : []),
        ...(siblings.length ? [`sibling tests: ${siblings.join(", ")}`] : []),
      ];
      return reasons.length ? [{ ...pull, reason: reasons.join("; ") }] : [];
    });
  return { matches, incomplete };
}

export async function warnOverlap(
  number: number,
  head: string,
  { github, repo, out, overlapDir = process.cwd(), readState }: CliDeps,
  state: (() => QueueWal | null | undefined) | undefined = readState,
): Promise<void> {
  const retry = `${CLI} overlap ${number} --head ${head}`;
  try {
    const pulls = await github.overlapPulls(number, head);
    const wal = state?.();
    const { matches, incomplete } = findings(pulls, number, head, wal, overlapDir);
    for (const match of matches)
      out(
        `overlap: #${match.number} (${["active", "queued", "open"][match.rank]}) ${match.reason}`,
      );
    const first = matches[0];
    if (first)
      out(
        `action: before final review, inspect #${first.number} with gh pr diff ${first.number} --repo ${repo} --name-only`,
      );
    if (incomplete.size || wal === undefined) {
      const missing = [...incomplete].map((pr) => `#${pr}`).join(", ");
      out(`overlap: read incomplete (${missing || "active batch unavailable"}); action: ${retry}`);
    } else if (!first) out(`overlap: no overlaps for #${number}`);
  } catch (error) {
    out(`overlap: read incomplete (${redact(String(error))}); action: ${retry}`);
  }
  const stale = staleMainAdvice(head, overlapDir);
  if (stale !== undefined) out(stale);
}

export async function runOverlap(argv: readonly string[], deps: CliDeps): Promise<number> {
  const [pr = "", flag, head = "", ...extra] = argv;
  if (!/^[1-9]\d*$/u.test(pr) || flag !== "--head" || !isSha(head) || extra.length)
    throw new Error(`usage: ${CLI} overlap <pr> --head <sha>`);
  await warnOverlap(Number(pr), head, deps);
  return 0;
}
