import { pythonRegex } from "../parity/regex.ts";
// Plan fields the local tick reads from one plan: the Owner thread, pause hold texts and the
// Items table rows, as `_owning_thread`, `_hold` and `_items_layout` read them in Python.
import type { Table } from "../plan-catalog/boundary.ts";
import { emptyItem, nextClock, type PlanState } from "../plan-catalog/crdt.ts";
import { scanFieldValues, trimNoBom } from "../plan-catalog/queries.ts";
import { stripUrlCredentials } from "../plan-catalog/ref-credentials.ts";
import type { PlanItemInput } from "./model.ts";
import { threadId } from "./snapshot.ts";

const NEEDS = pythonRegex(String.raw`^(?:(no)|yes\s*:\s*(\S.*))\Z`, "i");
const CELL_ESCAPE = pythonRegex(String.raw`\\([\\|])`);
const HARNESS = pythonRegex(String.raw`^[a-z0-9][a-z0-9._-]*\Z`);
const OWNER = new Set(["owner thread"]);
const FORGE_REPO = pythonRegex(String.raw`^[a-z0-9][a-z0-9-]*/[a-z0-9_.-]+\Z`, "i");
const REPO_URL = pythonRegex(
  String.raw`^[a-z][a-z0-9+.-]*://[^/\s]+/([^/\s]+)/([^/\s]+?)(?:\.git)?/?(?:[/?#]\S*)?\Z`,
  "i",
);

/**
 * Decode one table cell with `trimNoBom` (Python `str.strip()`, which matches `str.isspace()`
 * across all 0..0x10FFFF code points and keeps U+FEFF, U+200B, and U+180E).
 */
export const decodeCell = (raw: string): string => trimNoBom(raw).split(CELL_ESCAPE).join("");
/** `_owning_thread` without a snapshot: the single valid `Owner thread:` of Current state. */
export function owner(plain: readonly string[], end: number, maxChars: number): string | null {
  const values = scanFieldValues(plain.slice(0, end), OWNER).map(trimTicks);
  const [only] = values;
  const placeholder = only === "<owning-thread-id>";
  return values.length === 1 && !placeholder && threadId(only, maxChars) ? only : null;
}

/**
 * The last `Repo:` / `Repository:` / `Forge repo:` value of the Current state `span` as lowercase
 * owner/name, from plain text, backticks or a forge URL (credentials and paths dropped); else null.
 */
export function repo(plain: readonly string[], span: readonly [number, number]): string | null {
  const last = scanFieldValues(plain.slice(span[0], span[1])).map(trimTicks).at(-1);
  if (last === undefined) return null;
  const url = REPO_URL.exec(last);
  const name = url === null ? last : `${url[1]}/${url[2]}`;
  const tail = name.split("/")[1];
  return FORGE_REPO.test(name) && tail !== "." && tail !== ".." ? name.toLowerCase() : null;
}

/** `_hold`: the text of one plan pause record. */
export function hold(slug: string, key: string): string {
  let shownKey = key;
  if (key.startsWith("ref ")) {
    try {
      shownKey = "ref " + stripUrlCredentials(key.slice(4));
    } catch {
      shownKey = "ref <invalid URL>";
    }
  }
  const space = shownKey.indexOf(" ");
  const [kind, value] =
    space === -1 ? [shownKey, ""] : [shownKey.slice(0, space), shownKey.slice(space + 1)];
  return `hold ${kind} ${slug}${value === "" ? "" : `/${value}`} until the owner resumes it`;
}

export function items(table: Table, held: ReadonlySet<string>): PlanItemInput[] {
  const column = (key: string) => table.columns.findIndex((entry) => entry.key === key);
  const [state, needs, threads, harnesses, after, prIssue] = [
    "state",
    "needsOwner",
    "threads",
    "harnesses",
    "after",
    "prIssue",
  ].map(column);
  return [...table.rows].map(([id, row]): PlanItemInput => {
    const cell = (index: number | undefined) => decodeCell(row[index ?? -1] ?? "");
    const list = cell(threads);
    const tids = list === "" ? [] : list.split(",").map(trimNoBom);
    let stored: unknown;
    try {
      stored = JSON.parse(cell(harnesses) || "{}");
    } catch {
      stored = {};
    }
    const tags =
      typeof stored === "object" && stored !== null && !Array.isArray(stored) ? stored : {};
    const thread_harnesses = Object.fromEntries(
      tids.flatMap((tid) => {
        const tag: unknown = Object.hasOwn(tags, tid)
          ? (tags as Record<string, unknown>)[tid]
          : undefined;
        return typeof tag === "string" && HARNESS.test(tag) ? [[tid, tag]] : [];
      }),
    );
    const afterCell = cell(after);
    const afterIds = afterCell === "" ? [] : afterCell.split(",").map(trimNoBom);
    const prCell = cell(prIssue);
    const owned = NEEDS.exec(cell(needs));
    return {
      id,
      state: cell(state),
      needs: owned === null || owned[1] === undefined,
      threads: tids,
      thread_harnesses,
      held: held.has(id),
      ...(afterIds.length === 0 ? {} : { after: afterIds }),
      ...(prCell === "" ? {} : { prIssue: prCell }),
    };
  });
}

/** Python `str.strip("`")`. */
export function trimTicks(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value[start] === "`") start += 1;
  while (end > start && value[end - 1] === "`") end -= 1;
  return value.slice(start, end);
}

/** The PR / issue cells `heldItems` matches pause refs against. */
export function refState(table: Table): PlanState {
  const index = table.columns.findIndex((entry) => entry.key === "prIssue");
  return refsState(
    [...table.rows].map(([id, row]) => [
      id,
      index === -1 ? undefined : decodeCell(row[index] ?? ""),
    ]),
  );
}

/** The same from each item ID and its PR / issue cell (undefined without that column). */
export function refsState(rows: readonly (readonly [string, string | undefined])[]): PlanState {
  const clock = nextClock("markdown-import", 0);
  return Object.fromEntries(
    rows.map(([id, ref]) => {
      const item = emptyItem();
      if (ref !== undefined) item.fields.prIssue = { value: ref, clock };
      return [id, item];
    }),
  );
}
