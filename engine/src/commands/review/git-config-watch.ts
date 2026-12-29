// Git validates the baseline outside the lock. Inside, admit only a small, unambiguous
// subset. Keep all non-branch settings in order, including duplicate URLs and rewrites.
import { Buffer } from "node:buffer";
import { lstatSync } from "node:fs";
import { join } from "node:path";

import { pythonRegex } from "../../parity/regex.ts";
import { deferNow } from "../shared/result.ts";
import { probeFile, fastFileMatch, type ReadJournal } from "./read-journal.ts";

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const section = pythonRegex(
  String.raw`^\[([A-Za-z0-9-]+)(?:[ \t]+"([^"\\]+)")?\][ \t]*(?:[#;].*)?\Z`,
);
const setting = pythonRegex(
  String.raw`^[A-Za-z][A-Za-z0-9-]*(?:[ \t]*=[ \t]*(?:[^"\\#;]|"[^"\\]*")*)?(?:[#;].*)?\Z`,
);
const packedLine = pythonRegex(
  String.raw`^([0-9a-f]{40}(?:[0-9a-f]{24})?) (refs/[^\x00-\x20\x7f]+)\Z`,
);
const peeled = pythonRegex(String.raw`^\^[0-9a-f]{40}(?:[0-9a-f]{24})?\Z`);
const indent = pythonRegex(String.raw`^[ \t]+`);
const newline = pythonRegex(String.raw`\r?\n`);

function plain(path: string) {
  const file = probeFile(path);
  if (file.kind === "absent") return;
  if (file.kind !== "file" || file.meta[1] !== undefined) deferNow("unsupported Git file");
  return file;
}

// The config without its branch sections, which no landing input reads. Defers when unsure.
export function gitConfigSemantic(path: string): string | undefined {
  const file = plain(path);
  if (!file) return;
  const lines: string[] = [];
  let branch: boolean | undefined;
  for (const raw of utf8.decode(file.bytes).split(newline)) {
    if (raw.includes("\0") || raw.includes("\r")) deferNow("unsupported Git configuration");
    const line = raw.replace(indent, "");
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    const match = section.exec(line);
    if (match) {
      const name = match[1]?.toLowerCase();
      if (name === "include" || name === "includeif") deferNow("Git include needs Python");
      branch = name === "branch" && match[2] !== undefined;
    } else if (branch === undefined || !setting.test(line)) deferNow("unsupported Git setting");
    if (!branch) lines.push(line);
  }
  return lines.join("\n");
}

export function watchGitConfigSemantic(
  journal: ReadJournal,
  common: string,
  git: string,
): string[] {
  const path = join(common, "config");
  const worktree = join(git, "config.worktree");
  const expected = gitConfigSemantic(path);
  const hash = plain(worktree)?.hash;
  journal.addCheck(() => gitConfigSemantic(path) === expected && plain(worktree)?.hash === hash);
  return [...(expected === undefined ? [] : [path]), ...(hash === undefined ? [] : [worktree])];
}

function packedRefs(file: ReturnType<typeof plain>, targets: ReadonlySet<string>) {
  const result = new Map<string, string>();
  if (!file) return result;
  const text = utf8.decode(file.bytes);
  if (text.includes("\r")) deferNow("invalid packed refs");
  const lines = text.split("\n");
  if (lines.pop() !== "") deferNow("truncated packed refs");
  if (lines[0]?.startsWith("# pack-refs with: ") === true) lines.shift();
  let canPeel = false;
  for (const line of lines) {
    if (canPeel && peeled.test(line)) {
      canPeel = false;
      continue;
    }
    const match = packedLine.exec(line);
    const ref = match?.[2];
    if (match === null || ref === undefined || match[1] === undefined || result.has(ref))
      deferNow("invalid packed refs");
    canPeel = true;
    if (targets.has(ref)) result.set(ref, match[1]);
  }
  return result;
}

// Compare the resolved IDs and symref paths even when git packs loose tips.
export function watchScopedRefs(
  journal: ReadJournal,
  git: string,
  common: string,
  remotes: ReadonlySet<string>,
  follow: (bytes: Buffer) => string[],
): void {
  const path = join(common, "packed-refs");
  const before = plain(path);
  const targets = new Set<string>();
  const chains = () => {
    const root = lstatSync(join(common, "refs/remotes"), { throwIfNoEntry: false });
    if (root && !root.isDirectory()) deferNow("unsupported remote refs");
    const head = plain(join(git, "HEAD")) ?? deferNow("missing HEAD");
    return [
      follow(head.bytes),
      ...[...remotes].map((name) => follow(Buffer.from(`ref: refs/remotes/${name}/HEAD`))),
    ];
  };
  const initial = chains();
  for (const chain of initial)
    for (const ref of chain) if (ref.startsWith("refs/")) targets.add(ref);
  const packed = packedRefs(before, targets);
  const resolve = (refs: string[][], ids: ReadonlyMap<string, string>) =>
    JSON.stringify(
      refs.map((chain) => {
        const last = chain.at(-1) ?? "";
        return last.startsWith("refs/") ? [...chain, ids.get(last) ?? "absent"] : chain;
      }),
    );
  const expected = resolve(initial, packed);
  journal.addCheck(() => {
    const next = before && fastFileMatch(path, before) ? packed : packedRefs(plain(path), targets);
    return resolve(chains(), next) === expected;
  });
}
