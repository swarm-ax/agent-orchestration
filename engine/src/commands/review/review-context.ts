// #617 P4b: `orch_outcomes.review_context` and `orch_review_rounds._review_history_context`.
import { preference } from "../../core/assets.ts";
import { itemOf, reviewContextOf, text, type Canonical, type Row } from "../../outcomes/entry.ts";
import { CatalogReadError, norm, resolver, type Catalog } from "../../reviewer-selection/entry.ts";
import { orchCommand } from "../landing/command.ts";
import { JsonDecodeError } from "../landing/forge/errors.ts";
import { isDict, pyJsonLoads, type PyJson } from "../landing/forge/py-json.ts";
import { aliasRepo, type Aliases } from "../landing/identity.ts";
import { ledgerLines } from "../ledger/reader.ts";
import { deferralReason } from "../shared/result.ts";
import { Defer } from "./report-text.ts";

export type ReviewContextInput = {
  path: string;
  aliases: Aliases;
  row: Row;
  now: number;
  catalog: () => Catalog;
  assets: Parameters<typeof preference>[0];
};
class Stop extends Error {}
const plain = (v: PyJson): unknown =>
  Array.isArray(v)
    ? v.map(plain)
    : isDict(v)
      ? Object.fromEntries([...v].map(([k, x]) => [k, plain(x)]))
      : v;

function readRows(path: string, aliases: Aliases, repo: string, ref: string): Row[] {
  const rows: Row[] = [];
  const fail = (k: string, m: string): never => {
    throw k === "access" || k === "unreachable" ? new Stop(m) : new Defer(m);
  };
  try {
    for (const { text: line } of ledgerLines(path, { stable: true, fail })) {
      let v: PyJson;
      try {
        v = pyJsonLoads(line);
      } catch (e) {
        if (e instanceof JsonDecodeError) continue;
        throw e;
      }
      if (!isDict(v)) continue;
      const r = plain(v) as Row;
      const it = itemOf(aliases, r);
      const orphan =
        r.event === "select-receipt" &&
        (r.ref === null || r.ref === undefined) &&
        aliasRepo(text(r, "repo"), aliases) === repo;
      if ((it?.repo === repo && it.ref === ref) || orphan) rows.push(r);
    }
  } catch (e) {
    if (!(e instanceof Stop)) throw e;
  }
  return rows;
}

export function reviewContext(i: ReviewContextInput): Row {
  const [it, model] = [itemOf(i.aliases, i.row), text(i.row, "implementer")];
  if (!it || model === null) return {};
  const match = resolver(i.catalog());
  const canonical: Canonical = (raw) => {
    if (raw === null) return null;
    const id = match(raw, true, true)[0]?.get("id");
    return typeof id === "string" ? id : norm(raw) || null;
  };
  const h = preference(i.assets, "history.continuation_hours");
  const hrs = typeof h === "number" && Number.isInteger(h) && h > 0 ? h : 24;
  try {
    return reviewContextOf(
      readRows(i.path, i.aliases, it.repo, it.ref),
      { aliases: i.aliases, canonical, now: i.now, continuationHours: hrs },
      it,
      model,
    );
  } catch (e) {
    const why = deferralReason(e);
    if (why !== undefined) throw new Defer(why);
    throw e;
  }
}

export function reviewHistoryContext(
  i: ReviewContextInput & { commandArgs: Row },
  emit: (line: string) => void,
): Row {
  try {
    return reviewContext(i);
  } catch (e) {
    if (e instanceof Defer && !(e instanceof CatalogReadError)) throw e;
    emit(
      `advisory: implementer history context unavailable. Run ${orchCommand(i.commandArgs, "ledger-check", ["--ledger", i.path], ["assets"])}`,
    );
    return {};
  }
}
