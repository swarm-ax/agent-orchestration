import { canonicalLogRung } from "../commands/ledger/log-rungs.ts";
import type { YamlValue } from "../core/entry.ts";
import { blockerAt, completionActions, completionRetry, logCommand } from "./handback-actions.ts";
import { handbackAttribution, handbackSnapshot } from "./handback-attribution.ts";
import { handbackCatalog } from "./handback-catalog.ts";
import { prepareCompletion } from "./handback-completion.ts";
import { handbackLookup } from "./handback-lookup.ts";
import { observeHandbacks } from "./handback-observe.ts";
import type { ReportRequest } from "./handback-report.ts";
import { deferNow, handled, type LedgerCommandResult, type LedgerEnv } from "./types.ts";

function missingDesign(request: ReportRequest, fields: Record<string, string>): string[] {
  return request.designBlock
    ? Object.entries(fields)
        .filter(([, value]) => value === "")
        .map(([name]) => (name === "run" ? "--run-id" : `--${name}`))
    : [];
}

const completionOutput = (exit: number, lines: string[]): string =>
  exit === 0 ? [...lines, ""].join("\n") : "";

const handbackClock = (explicit: number | undefined): number => explicit ?? Date.now() * 1000;

function shouldRecord(auto: boolean, fields: string[], receiptOnly: boolean): boolean {
  const record = auto && fields.every((value) => value !== "");
  if (record && receiptOnly) deferNow("receipt and completion need Python");
  return record;
}

export function routeUnfinished(
  env: LedgerEnv,
  request: ReportRequest,
  status: string,
  line: number,
  header: string[],
  validation: { invalid: boolean; invalidEffective: boolean },
  receiptOnly = false,
): LedgerCommandResult {
  const { ref: raw, catalog: catalogName } = request;
  const settings = handbackLookup(env, request);
  const { repo, ref, limit, auto, ledger } = settings;
  const blocked = status === "blocked";
  const blockedView = blocked ? handbackCatalog(env, catalogName, header) : undefined;
  let catalog = blocked ? (blockedView ?? new Map<string, YamlValue>()) : undefined;
  const load = () =>
    (catalog ??= handbackCatalog(env, catalogName) ?? new Map<string, YamlValue>());
  const snapshot = handbackSnapshot(ledger);
  const lookup = { ...settings, now: handbackClock(settings.now) };
  const completion = handbackAttribution(
    request,
    lookup,
    validation.invalidEffective,
    snapshot.rows,
    (value) => canonicalLogRung(value, load()),
  );
  const { run, effective } = completion;
  const command = logCommand(request, repo, ref, run, effective);
  const missing = missingDesign(request, { repo, ref, run, effective });
  if (missing.length > 0)
    return handled(1, [
      ...header,
      `action: supply ${missing.join(", ")} and run ${request.rerunDesign()}`,
    ]);
  const record = shouldRecord(auto, [repo, ref, run, effective], receiptOnly);
  const prepared = record
    ? prepareCompletion(
        env,
        request,
        lookup,
        completion,
        snapshot,
        canonicalLogRung(effective, load()) ?? deferNow("handback effective rung needs Python"),
        (path, savedRung) => completionRetry(path, logCommand(request, repo, ref, run, savedRung)),
      )
    : undefined;
  const observation: string[] = [];
  const count =
    limit && effective && (!blocked || blockedView !== undefined)
      ? observeHandbacks(
          snapshot.strict,
          prepared?.projected ?? snapshot.rows,
          lookup,
          effective,
          load(),
          observation,
        )
      : 0;
  if (prepared !== undefined) {
    const actions = completionActions(
      request,
      completion,
      lookup,
      count,
      blocked ? line : undefined,
    );
    const result = prepared.record();
    if (result.status === "defer") return result;
    const after = completionOutput(result.exitCode, [...observation, ...actions]);
    return {
      status: "handled",
      exitCode: result.exitCode,
      stdout: [...header, result.stdout + after].join("\n"),
      stderr: result.stderr,
    };
  }
  header.push(...observation);
  const why = auto
    ? "complete the missing or ambiguous receipt fields"
    : "preferences.handback.auto_classify is false; record this handback manually";
  header.push(`advisory: ${raw}: ${why}`);
  if (blocked) header.push(`advisory: blocker at ${blockerAt(request, line)}`);
  return handled(validation.invalid ? 1 : 0, [...header, `action: ${command}`]);
}
