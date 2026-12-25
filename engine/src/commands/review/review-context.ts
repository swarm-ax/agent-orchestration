// #617 P4b: `orch_outcomes.review_context` and `orch_review_rounds._review_history_context`.
import { preference } from "../../core/assets.ts";
import type { YamlMap } from "../../core/yaml.ts";
import {
  itemOf,
  reviewContextOf,
  text as rowText,
  type Canonical,
  type Row,
} from "../../outcomes/entry.ts";
import { orchCommand } from "../landing/command.ts";
import { JsonDecodeError } from "../landing/forge/errors.ts";
import { isDict, pyJsonLoads, type PyJson } from "../landing/forge/py-json.ts";
import { aliasRepo, type Aliases } from "../landing/identity.ts";
import { ledgerLines } from "../ledger/reader.ts";
import { deferralReason } from "../shared/result.ts";
import { Defer } from "./report-text.ts";

export type ReviewContextInput = {
  readonly path: string;
  readonly aliases: Aliases;
  readonly row: Row;
  readonly now: number;
  readonly canonical: Canonical;
  readonly assets: YamlMap;
};
class AccessStop extends Error {}
const plain = (v: PyJson): unknown =>
  Array.isArray(v)
    ? v.map(plain)
    : isDict(v)
      ? Object.fromEntries([...v].map(([k, x]) => [k, plain(x)]))
      : v;

function readContextRows(path: string, aliases: Aliases, repo: string, ref: string): Row[] {
  const rows: Row[] = [];
  const fail = (kind: string, reason: string): never => {
    throw kind === "access" || kind === "unreachable" ? new AccessStop(reason) : new Defer(reason);
  };
  try {
    for (const { text } of ledgerLines(path, { stable: true, fail })) {
      let parsed: PyJson;
      try {
        parsed = pyJsonLoads(text);
      } catch (error) {
        if (error instanceof JsonDecodeError) continue;
        throw error;
      }
      if (!isDict(parsed)) continue;
      const row = plain(parsed) as Row;
      const item = itemOf(aliases, row);
      const orphan =
        row.event === "select-receipt" &&
        (row.ref === null || row.ref === undefined) &&
        aliasRepo(rowText(row, "repo"), aliases) === repo;
      if ((item?.repo === repo && item.ref === ref) || orphan) rows.push(row);
    }
  } catch (error) {
    if (!(error instanceof AccessStop)) throw error;
  }
  return rows;
}

/** `orch_outcomes.review_context`: inherits attempt context once for a new review turn. */
export function reviewContext(input: ReviewContextInput): Row {
  const [item, model] = [itemOf(input.aliases, input.row), rowText(input.row, "implementer")];
  if (item === undefined || model === null) return {};
  const raw = preference(input.assets, "history.continuation_hours");
  const continuationHours = typeof raw === "number" && Number.isInteger(raw) && raw > 0 ? raw : 24;
  try {
    const rows = readContextRows(input.path, input.aliases, item.repo, item.ref);
    const opts = {
      aliases: input.aliases,
      canonical: input.canonical,
      now: input.now,
      continuationHours,
    };
    return reviewContextOf(rows, opts, item, model);
  } catch (error) {
    const reason = deferralReason(error);
    if (reason !== undefined) throw new Defer(reason);
    throw error;
  }
}

/** `orch_review_rounds._review_history_context`: warns and returns `{}` on non-defer errors. */
export function reviewHistoryContext(
  input: ReviewContextInput & { readonly commandArgs: Row },
  emit: (line: string) => void,
): Row {
  try {
    return reviewContext(input);
  } catch (error) {
    if (error instanceof Defer) throw error;
    const cmd = orchCommand(
      input.commandArgs,
      "ledger-check",
      ["--ledger", input.path],
      ["assets"],
    );
    emit(`advisory: implementer history context unavailable. Run ${cmd}`);
    return {};
  }
}
