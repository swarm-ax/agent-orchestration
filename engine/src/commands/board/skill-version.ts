// `_skill_version_notes` for `board --mine` and `--ack-version`.
import { readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";

import { pythonRegex } from "../../parity/regex.ts";
import { skillFile } from "../../skill-dir.ts";
import { shellQuote } from "../../supervision/text.ts";
import type { SelectionResult } from "../selection/types.ts";
import type { Parsed } from "./args.ts";
import { isMap, own, type Json } from "./listing.ts";
import * as lock from "./owner-lock.ts";
import { parseJson, readState } from "./read.ts";

const QUIET = "No orchestrator-facing changes.";
const ACCESS_ERR = "restore access to the skill and version acknowledgements";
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
type VerOut =
  | { kind: "ok"; notes: string[]; ack: string | undefined }
  | { kind: "exit"; result: SelectionResult };

const ver = (v: unknown): Semver | undefined => {
  const m = typeof v === "string" ? VERSION.exec(v) : null;
  return m === null ? undefined : [Number(m[1]), Number(m[2]), Number(m[3])];
};
const cmp = (a: Semver, b: Semver): number => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

function readDirVersion(dir: string): { version: string; dir: string } | undefined {
  try {
    const match = VERSION_LINE.exec(readFileSync(join(dir, "SKILL.md"), "utf8"));
    return match?.[1] !== undefined ? { version: match[1], dir } : undefined;
  } catch {
    return undefined;
  }
}

function readSkill(vars: NodeJS.ProcessEnv): { version: string; entries: Map<string, string[]> } {
  const cli = vars.AO_PYTHON_CLI ?? "";
  let cliDir: string | undefined;
  if (cli.startsWith("/")) {
    cliDir = dirname(dirname(cli));
    try {
      cliDir = dirname(dirname(realpathSync(cli)));
    } catch {
      /* keep */
    }
  }
  const candidates = [
    dirname(skillFile("SKILL.md", vars)),
    ...(cliDir !== undefined ? [cliDir] : []),
    dirname(skillFile("SKILL.md", {})),
  ];
  const found = candidates.map(readDirVersion).find((entry) => entry !== undefined);
  if (found === undefined) throw new Error("missing-version");
  const { version, dir } = found;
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
  return { version, entries };
}

export function skillVersionNotes(
  vars: NodeJS.ProcessEnv,
  parsed: Parsed,
  pdir: string,
  opts: OwnerOpts,
  tracked: boolean,
  deferRefusalLock = false,
):
  | {
      kind: "ok";
      preview: { kind: "ok"; notes: string[]; ack: string | undefined };
      commit: () => VerOut;
    }
  | { kind: "exit"; result: SelectionResult; lockRefusal?: () => void } {
  let skill: { version: string; entries: Map<string, string[]> };
  try {
    skill = readSkill(vars);
  } catch (error) {
    const miss = (error as Error).message === "missing-version";
    const failed = lock.failResult(miss ? "restore the installed version in SKILL.md" : ACCESS_ERR);
    // A new object: scriptc refuses to widen `failed` to this return type in place (SC6001).
    return { kind: "exit", result: failed.result };
  }
  const { version, entries } = skill;
  const current = ver(version) as Semver;
  const state = join(pdir, ".skill-versions.json");
  lock.checkLockFile(state + lock.LOCK_SUFFIX);
  const raw = readState(state, "{}");
  const loaded = parseJson(raw.text);
  let [baseline, best] = [version, undefined as Semver | undefined];
  if (tracked)
    for (const k of entries.keys()) {
      const t = ver(k);
      if (t !== undefined && cmp(t, current) < 0 && (!best || cmp(t, best) > 0))
        [best, baseline] = [t, k];
    }
  const words = ["orch.py", "board", "--ack-version", version];
  for (const f of ["--mine", "--plans-dir", "--assets"]) {
    const v = parsed.flags.get(f);
    if (typeof v === "string") words.push(f, v);
  }
  const ackCmd = words.map(shellQuote).join(" ");
  const [r, fail] = [lock.pyRepr, lock.failResult];
  let body: string | undefined;
  const compute = (cur: unknown): VerOut => {
    body = undefined;
    if (!isMap(cur)) return fail("invalid skill versions");
    const stored = own(cur, opts.mine);
    if (stored !== undefined && stored !== null && ver(stored) === undefined)
      return fail(`repair invalid version acknowledgement ${r(stored)} for ${r(opts.mine)}`);
    if (opts.ackVersion !== undefined && opts.ackVersion !== version)
      return fail(
        `cannot acknowledge ${r(opts.ackVersion)}; acknowledge installed version ${version}`,
      );
    let previous = opts.ackVersion ?? (typeof stored === "string" ? stored : baseline);
    const prev = ver(previous) as Semver;
    const matched = [...entries.keys()].flatMap((k) => {
      const t = ver(k);
      return t && cmp(prev, t) < 0 && cmp(t, current) <= 0 ? [[k, t] as const] : [];
    });
    const updates = matched.sort((a, b) => cmp(b[1], a[1])).map(([k]) => entries.get(k) ?? []);
    const quiet = updates.length > 0 && updates.every((u) => u.length === 1 && u[0] === QUIET);
    if (entries.has(version) && quiet) previous = version;
    body =
      stored === previous ? undefined : lock.pyJson({ ...cur, [opts.mine]: previous }, true) + "\n";
    const show = opts.ackVersion === undefined && cmp(ver(previous) as Semver, current) < 0;
    const head = `skill updated v${previous}→v${version}; re-read SKILL.md and the listed references`;
    const notes = show ? [head, ...updates.flatMap((l) => l.filter((x) => x !== QUIET))] : [];
    return { kind: "ok", notes, ack: show ? ackCmd : undefined };
  };
  const first = compute(loaded);
  if (first.kind === "exit") {
    const lockRefusal = () => lock.touchLock(state + lock.LOCK_SUFFIX);
    if (deferRefusalLock) return { kind: "exit", result: first.result, lockRefusal };
    lockRefusal();
    return { kind: "exit", result: first.result };
  }
  const commit = (): VerOut => {
    let fresh: VerOut = first;
    const next = (cur: Json) => ((fresh = compute(cur)), fresh.kind === "ok" ? body : undefined);
    const e = lock.casCommit(state, "{}", raw, loaded, next, ACCESS_ERR);
    return e !== undefined ? lock.failResult(e) : fresh;
  };
  return { kind: "ok", preview: first, commit };
}
