// The changed paths a review round with blocking findings records, so launch briefs can project them
// into path antibodies (brief-ledger.ts). Advisory data: any doubt records nothing.
import { Buffer, isUtf8 } from "node:buffer";

import { normalizedAntibodyPath } from "../../brief-paths.ts";
import { checkoutGit } from "../../core/git-checkout.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { isMap, type Row } from "./projection.ts";

const blocking = ["regression-vs-base", "security", "data-loss", "false-pass", "hang"];
const objectId = pythonRegex(String.raw`^(?:[0-9a-f]{40}|[0-9a-f]{64})\Z`);
const LIMIT = 64;

const isId = (value: unknown): value is string => typeof value === "string" && objectId.test(value);

function hasBlocking(classes: unknown): boolean {
  if (!isMap(classes)) return false;
  return blocking.some((kind) => {
    const weight = classes[kind];
    return typeof weight === "number" && Number.isFinite(weight) && weight > 0;
  });
}

/** The NUL-separated names that are valid UTF-8. */
function names(bytes: Uint8Array): string[] {
  const found: string[] = [];
  let start = 0;
  for (let end = bytes.indexOf(0); end >= 0; end = bytes.indexOf(0, start)) {
    const name = bytes.subarray(start, end);
    if (isUtf8(name)) found.push(Buffer.from(name).toString("utf8"));
    start = end + 1;
  }
  return found;
}

/** `row` with `paths`: what BASE...HEAD changes in `repoDir`, sorted and capped. */
export function withFindingPaths(
  row: Row,
  repoDir: string | undefined,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Row {
  const { base, head } = row;
  if (repoDir === undefined || row.result === "clean" || Object.hasOwn(row, "paths")) return row;
  if (!hasBlocking(row.finding_classes) || !isId(base) || !isId(head)) return row;
  const git = checkoutGit({ cwd: repoDir, env });
  const tree = ["diff-tree", "--merge-base", "--no-commit-id", "--name-only", "--no-renames"];
  const diff = git([...tree, "-r", "-z", base, head, "--"]);
  if (diff.code !== 0) return row;
  const paths = new Set(names(diff.stdoutBytes).map(normalizedAntibodyPath).filter(Boolean));
  if (paths.size === 0) return row;
  return { ...row, paths: Array.from(paths).sort().slice(0, LIMIT) };
}
