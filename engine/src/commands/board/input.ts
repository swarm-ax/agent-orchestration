import { deferNow } from "../selection/types.ts";
import { coverage, isMap, own, readPages, t3Rows, UNREADABLE } from "./listing.ts";
import { readJson } from "./read.ts";
import { absent } from "./sandbox.ts";

const UNREADABLE_INPUT = "provide readable conversation snapshot JSON";

/** What the oracle reads of a listing: its harness and whether its pages cover every open thread. */
type Listing = { harness?: string; coverage?: string };
/** The raw rows of an input and the row keys the tick's guard checks before any row is parsed. */
type Plain = { raw: readonly unknown[]; texts: readonly string[]; stamps: readonly string[] };
/** The rows of a conversation input and its listing, or the oracle's refusal. */
export type Rows = {
  rows: () => unknown[];
  listing: Listing;
  plain: Plain;
  notes?: readonly string[];
};
export type Input = Rows | { fault: string };

/** A conversation snapshot file must be an object whose `threads` is an array. */
export function snapshotInput(file: string): Input {
  if (absent(file)) return { fault: UNREADABLE_INPUT };
  const data = readJson(file);
  const rows = isMap(data) ? own(data, "threads") : undefined;
  if (!Array.isArray(rows))
    return { fault: "repair invalid conversation snapshot; provide a threads array" };
  const listing = isMap(data) ? own(data, "listing") : undefined;
  const text = (key: string): string | undefined => {
    const value = isMap(listing) ? own(listing, key) : undefined;
    if (value !== undefined && value !== null && typeof value !== "string")
      deferNow("listing field needs Python");
    return typeof value === "string" ? value : undefined;
  };
  const harness = text("harness");
  const covers = text("coverage");
  const fields: { harness?: string; coverage?: string } = {};
  if (harness !== undefined) fields.harness = harness;
  if (covers !== undefined) fields.coverage = covers;
  const plain = {
    raw: rows as unknown[],
    texts: ["harness"],
    stamps: ["last_activity_at", "reset_at"],
  };
  return { rows: () => rows as unknown[], listing: fields, plain };
}

export function listingInput(files: readonly string[]): Input {
  const pages = readPages(files);
  if ("fault" in pages)
    return { fault: pages.fault === UNREADABLE ? UNREADABLE_INPUT : pages.fault };
  const plain = { raw: pages.flatMap((page) => page.rows), texts: [], stamps: ["updatedAt"] };
  return {
    rows: () => t3Rows(pages),
    listing: { harness: "t3", coverage: coverage(pages) },
    plain,
  };
}

export { codexInput } from "./codex-input.ts";
