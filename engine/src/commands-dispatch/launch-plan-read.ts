// Read launch plan paths and pause scopes before dispatch can write.
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
} from "node:fs";
import { dirname, join } from "node:path";

import { scanPlanText, type Plan } from "../commands/plans/plan-file.ts";
import {
  holdOf,
  matchingPauseScope,
  pauseLayout,
  readPauseSnapshot,
  readRecords,
} from "../commands/plans/records.ts";
import { expandUser, pyJoin } from "../commands/shared/paths.ts";
import { finishedResult } from "../commands/shared/result.ts";
import { norm } from "../reviewer-selection/entry.ts";
import { deferNow } from "./result.ts";

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

// Track active expansions, not total hops: an acyclic chain can exceed the kernel's
// traversal limit, and a path can revisit a link after its expansion completes.
function pyRealPath(raw: string): string {
  const stack = [{ segments: raw.split("/").reverse(), link: "" }];
  const resolved: string[] = [];
  const active = new Set<string>();
  for (let frame = stack.at(-1); frame !== undefined; frame = stack.at(-1)) {
    const part = frame.segments.pop();
    if (part === undefined) {
      active.delete(frame.link);
      stack.pop();
      continue;
    }
    if (part === "" || part === ".") continue;
    if (part === "..") {
      resolved.pop();
      continue;
    }
    const path = "/" + [...resolved, part].join("/");
    let link = false;
    try {
      link = lstatSync(path).isSymbolicLink();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR" && code !== "EACCES" && code !== "EPERM")
        deferNow("plan path needs Python");
    }
    if (!link) {
      resolved.push(part);
      continue;
    }
    if (active.has(path)) deferNow("plan path symlink loop");
    let target: string;
    try {
      // The native filesystem API accepts text paths. Use strict decoding so it
      // never opens a different entry that spells a replacement character.
      target = utf8.decode(readlinkSync(path, { encoding: "buffer" }));
    } catch {
      return deferNow("plan path needs Python");
    }
    active.add(path);
    stack.push({ segments: target.split("/").reverse(), link: path });
    if (target.startsWith("/")) resolved.length = 0;
  }
  return "/" + resolved.join("/");
}

export function resolvePlanPath(specAbs: string, plan: string, home?: string): string {
  const expanded = expandUser(plan, home);
  if (expanded === undefined || expanded.includes("\0")) deferNow("plan path needs Python");
  return pyRealPath(pyJoin(dirname(specAbs), expanded));
}

export function launchPauseRef(title: string): string {
  const ref = norm(title).slice(0, 48);
  return ref.endsWith("-") ? ref.slice(0, -1) : ref;
}

type PlanRead = { kind: "clear" } | { kind: "unreadable" } | { kind: "read"; plan: Plan };

function readPlan(path: string): PlanRead {
  try {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd, { bigint: true });
      if (!stat.isFile()) return { kind: "unreadable" };
      const bytes = readFileSync(fd);
      let text: string;
      try {
        text = utf8.decode(bytes);
      } catch {
        return { kind: "unreadable" };
      }
      if (!text.includes("<!-- orch:paused ")) return { kind: "clear" };
      return {
        kind: "read",
        plan: {
          ...scanPlanText(text),
          path,
          base: {
            bytes,
            stamp: `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.mode}`,
            mode: Number(stat.mode & 0o7777n),
          },
        },
      };
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { kind: "clear" };
    if (code !== undefined) return { kind: "unreadable" };
    throw error;
  }
}

type Pause = { hold?: string; unreadable?: string };

export function inspectPause(path: string, ref: string, thread: string, explicit: boolean): Pause {
  const read = readPlan(path);
  if (read.kind === "clear") return {};
  if (read.kind === "unreadable") return { unreadable: path };
  const { plan } = read;
  let records: ReturnType<typeof readRecords>["records"];
  try {
    records = readRecords(plan).records;
  } catch (error) {
    if (finishedResult(error) !== undefined) return { unreadable: path };
    throw error;
  }
  if (records.size === 0 || (!explicit && ref === "" && thread === "")) return {};
  const key =
    explicit && records.has("plan")
      ? "plan"
      : matchingPauseScope(
          plan,
          pauseLayout(plan),
          records,
          ref,
          thread,
          () => readPauseSnapshot(path).threads,
        );
  return key === undefined ? {} : { hold: holdOf(plan.path, key) };
}

export function scanPauses(
  folder: string,
  ref: string,
  thread: string,
): { hold?: string; unreadable: string[] } {
  let names: Buffer[];
  try {
    names = readdirSync(folder, { encoding: "buffer" });
  } catch (error) {
    return { unreadable: (error as NodeJS.ErrnoException).code === "ENOENT" ? [] : [folder] };
  }
  const unreadable: string[] = [];
  let hold: string | undefined;
  const markdown = Buffer.from(".md");
  const log = Buffer.from(".log.md");
  const slugs = names
    .filter(
      (name) =>
        name.subarray(-markdown.length).equals(markdown) && !name.subarray(-log.length).equals(log),
    )
    .map((name) => name.subarray(0, name.length - markdown.length));
  slugs.sort((left, right) => Buffer.compare(left, right));
  for (const slug of slugs) {
    let decoded: string;
    try {
      decoded = utf8.decode(slug);
    } catch {
      return deferNow("plan filename needs Python");
    }
    const found = inspectPause(
      join(folder, decoded + ".md"),
      hold === undefined ? ref : "",
      hold === undefined ? thread : "",
      false,
    );
    hold ??= found.hold;
    if (found.unreadable !== undefined) unreadable.push(found.unreadable);
  }
  unreadable.sort((left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right)));
  return hold === undefined ? { unreadable } : { hold, unreadable };
}
