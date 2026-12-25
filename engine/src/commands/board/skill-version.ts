// `_skill_version_notes` for `board --mine` and `--ack-version`.
import { readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";

import { pythonRegex } from "../../parity/regex.ts";
import { skillFile } from "../../skill-dir.ts";
import { shellQuote } from "../../supervision/text.ts";
import type { SelectionResult } from "../selection/types.ts";
import type { Parsed } from "./args.ts";
import { isMap, own } from "./listing.ts";
import * as lock from "./owner-lock.ts";
import { parseJson, readState } from "./read.ts";

const QUIET = "No orchestrator-facing changes.";
const VERSION_LINE = pythonRegex(String.raw`^  version:\s*"([0-9]+\.[0-9]+\.[0-9]+)"$`, "m");
const VERSION = pythonRegex(String.raw`^([0-9]+)\.([0-9]+)\.([0-9]+)\Z`);
const HEADING = pythonRegex(String.raw`^## ([0-9]+\.[0-9]+\.[0-9]+)\s*\Z`);
const SPLITLINES = pythonRegex(String.raw`\r\n|\n|\r`);

type Semver = readonly [number, number, number];
export type OwnerOpts = {
  mine: string;
  ackVersion: string | undefined;
  reminderHours: number;
  priorityEnabled: boolean;
};

const ver = (v: unknown): Semver | undefined => {
  const m = typeof v === "string" ? VERSION.exec(v) : null;
  return m === null ? undefined : [Number(m[1]), Number(m[2]), Number(m[3])];
};
const cmp = (a: Semver, b: Semver): number => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

function readSkill(vars: NodeJS.ProcessEnv): { version: string; entries: Map<string, string[]> } {
  const cli = vars.AO_PYTHON_CLI ?? "";
  let dir = cli.startsWith("/") ? dirname(dirname(cli)) : dirname(skillFile("SKILL.md"));
  if (cli.startsWith("/")) {
    try {
      dir = dirname(dirname(realpathSync(cli)));
    } catch {
      /* keep */
    }
  }
  const match = VERSION_LINE.exec(readFileSync(join(dir, "SKILL.md"), "utf8"));
  if (match?.[1] === undefined) throw new Error("missing-version");
  const refs = join(dir, "references");
  const isArc = (n: string) => n.startsWith("changelog-archive-") && n.endsWith(".md");
  const entries = new Map<string, string[]>();
  for (const name of ["changelog.md", ...readdirSync(refs).filter(isArc).sort()]) {
    let last: string[] | undefined;
    for (const line of readFileSync(join(refs, name), "utf8").split(SPLITLINES)) {
      const h = HEADING.exec(line);
      if (h?.[1] !== undefined) entries.set(h[1], (last = []));
      else if (last !== undefined && line.startsWith("- ")) last.push(line.slice(2).trim());
    }
  }
  return { version: match[1], entries };
}

function baselineFor(entries: Map<string, string[]>, current: Semver, version: string): string {
  let [baseline, best] = [version, undefined as Semver | undefined];
  for (const k of entries.keys()) {
    const t = ver(k);
    if (t !== undefined && cmp(t, current) < 0 && (!best || cmp(t, best) > 0))
      [best, baseline] = [t, k];
  }
  return baseline;
}

export function skillVersionNotes(
  vars: NodeJS.ProcessEnv,
  parsed: Parsed,
  pdir: string,
  opts: OwnerOpts,
  tracked: boolean,
):
  | { kind: "ok"; notes: string[]; ack: string | undefined; commit: () => string | undefined }
  | { kind: "exit"; result: SelectionResult } {
  const flock = lock.findFlock();
  let version = "";
  let entries = new Map<string, string[]>();
  try {
    ({ version, entries } = readSkill(vars));
  } catch (error) {
    return lock.failResult(
      (error as Error).message === "missing-version"
        ? "restore the installed version in SKILL.md"
        : "restore access to the skill and version acknowledgements",
    );
  }
  const current = ver(version) as Semver;
  const state = join(pdir, ".skill-versions.json");
  const lockPath = state + ".lock";
  lock.checkLockFile(lockPath);
  const raw = readState(state, "{}");
  const loaded = parseJson(raw.text);
  const refuse = (msg: string) => (lock.touchLock(flock, lockPath), lock.failResult(msg));
  if (!isMap(loaded)) return refuse("invalid skill versions");
  const stored = own(loaded, opts.mine);
  if (stored !== undefined && stored !== null && ver(stored) === undefined)
    return refuse(
      `repair invalid version acknowledgement ${lock.pyRepr(stored)} for ${lock.pyRepr(opts.mine)}`,
    );
  if (opts.ackVersion !== undefined && opts.ackVersion !== version)
    return refuse(
      `cannot acknowledge ${lock.pyRepr(opts.ackVersion)}; acknowledge installed version ${version}`,
    );
  const baseline = tracked ? baselineFor(entries, current, version) : version;
  let previous = opts.ackVersion ?? (typeof stored === "string" ? stored : baseline);
  const prev = ver(previous) as Semver;
  const matched = [...entries.keys()].flatMap((k) => {
    const t = ver(k);
    return t && cmp(prev, t) < 0 && cmp(t, current) <= 0 ? [[k, t] as const] : [];
  });
  const updates = matched.sort((a, b) => cmp(b[1], a[1])).map(([k]) => entries.get(k) ?? []);
  if (
    entries.has(version) &&
    updates.length > 0 &&
    updates.every((u) => u.length === 1 && u[0] === QUIET)
  )
    previous = version;
  const err = "restore access to the skill and version acknowledgements";
  const save = (cur: Record<string, unknown>) =>
    lock.pyJson({ ...cur, [opts.mine]: previous }, true) + "\n";
  const commit = () => {
    lock.touchLock(flock, lockPath);
    return stored === previous
      ? undefined
      : lock.casCommit(flock, state, "{}", raw, loaded, save, err);
  };
  if (opts.ackVersion !== undefined || cmp(ver(previous) as Semver, current) >= 0)
    return { kind: "ok", notes: [], ack: undefined, commit };
  const words = ["orch.py", "board", "--ack-version", version];
  for (const f of ["--mine", "--plans-dir"]) {
    const v = parsed.flags.get(f);
    if (typeof v === "string") words.push(f, v);
  }
  const head = `skill updated v${previous}→v${version}; re-read SKILL.md and the listed references`;
  const notes = [head, ...updates.flatMap((l) => l.filter((x) => x !== QUIET))];
  return { kind: "ok", notes, ack: words.map(shellQuote).join(" "), commit };
}
