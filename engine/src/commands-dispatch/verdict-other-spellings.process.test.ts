import { cleanRef } from "../projection/clean-ref.ts";
import {
  flags,
  identity,
  lines,
  receipt,
  runCases,
  type Case,
  type Fields,
} from "./verdict-harness.process.test.ts";

// Every label shape a writer stores for a suffixed slice row of the pull request, and the near
// misses Python counts or stops on.
type Over = { path?: string; event?: string; extra?: Fields; defers?: boolean };

function row(name: string, label: string | null, item: string, over: Over = {}): Case {
  const { path = "o/r", event = "select-receipt", extra = {}, defers = false } = over;
  const at = `github.com/${path}#12`;
  const fetch = { fetch: `github.com/${path}` };
  const pr = (id: string): Fields => ({ ...identity, repo_path: path, item_id: id, proof: fetch });
  return {
    name,
    remote: `https://github.com/${path}.git`,
    args: flags({ "--ref": at }),
    ledger: lines(receipt({ ref: cleanRef(at), ref_identity: pr("12") }), {
      event,
      ts: "2026-03-01T11:00:00+00:00",
      repo: "r",
      ref: label,
      run_id: "other-1",
      role: "reviewer",
      ref_identity: pr(item),
      ...extra,
    }),
    defers,
  };
}

const long = (size: number): string => `12-${"a".repeat(size)}`;
const written = (item: string, path = "o/r"): string => `github.com/${path}#${item}`;
const sha = "a".repeat(40);
const bounds = { base: sha, head: sha, ref_shadow: "x" };

const served: Case[] = [
  ...["select", "complete"].flatMap((event) =>
    [written("12-ab1c"), "o/r#12-ab1c"].map((label) =>
      row(`${event} row labelled ${label}`, label, "12-ab1c", { event, extra: bounds }),
    ),
  ),
  ...[written(long(50)), `o/r#${long(70)}`, `r#${long(70)}`].map((source) =>
    row(
      `64-character spelling of ${source.slice(0, 16)}`,
      String(cleanRef(source)).slice(0, 64),
      long(source.length - source.indexOf("#") - 4),
    ),
  ),
  row(
    "raw label of exactly 64 characters",
    written(long(64 - written("12-").length)),
    long(64 - written("12-").length),
  ),
  row("raw label over 64 characters", written(long(55)), long(55), { event: "complete" }),
  row("repository named after a route word", written("12-x", "org/issues"), "12-x", {
    path: "org/issues",
  }),
];

const routes = ["pull", "pulls", "pull-requests", "merge_requests", "issues", "PULL"];

const deferred: Case[] = [
  ...routes.map((route) =>
    row(`forge route ${route} before the hash`, `o/r/${route}/12#12-ab1c`, "12-ab1c", {
      defers: true,
    }),
  ),
  row("long forge route before the hash", `github.com/o/r/pull/12#${long(50)}`, long(50), {
    defers: true,
  }),
  row("owner named after a route word", written("12-x", "issues/r"), "12-x", {
    path: "issues/r",
    defers: true,
  }),
  ...[
    ["github.com-o-r#12-", "12-"],
    ["github.com/o/r#12-", "12-"],
    ["github.com/o/r#12---", "12---"],
    [`github.com/o/r#12${"-".repeat(55)}`, `12${"-".repeat(55)}`],
    [" github.com/o/r#12-", "12-"],
    ["github.com-o-r#12", "12-"],
  ].map(([label = "", item = ""]) =>
    row(`trailing hyphen ${label.length}: ${label.slice(0, 24)}`, label, item, { defers: true }),
  ),
  ...["github.com-o-r#12-ab1c", `github.com-o-${"r".repeat(48)}#12-ab1c`.slice(0, 64)].map(
    (label) =>
      row(`subject of 64 characters beside a label of ${label.length}`, label, "12-ab1c", {
        path: `o/${"r".repeat(48)}`,
        defers: true,
      }),
  ),
  ...[
    "/o/r#12-x",
    "github.com/o/r#12-x ",
    "github.com/o%2fr#12-x",
    "https://github.com/o/r#12-x",
    "o@r#12-x",
    "o/r?x#12-x",
    "#12-x",
    "o#r#12-x",
    "o/r#13-x",
  ].map((label) => row(`near miss ${label}`, label, "12-x", { defers: true })),
];

await runCases([...served, ...deferred]);
