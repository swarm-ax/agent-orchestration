import { isDeepStrictEqual } from "node:util";

import { markDecimal, preference } from "../../core/entry.ts";
import {
  parseYaml,
  splitLines,
  strip,
  stripComment,
  type YamlMap,
  type YamlValue,
} from "../../core/yaml.ts";
import { effectiveAssets } from "../../host/harness-view.ts";
import { ASCII } from "../../host/text.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { deferNow, finish, handled } from "../shared/result.ts";
import { admitAssetsMapping, resolvePoolId } from "./admit.ts";
import { scopedProviders } from "./provider-aliases.ts";
import { formatNumber, providersSpan, leadingIndent, editProviderLines } from "./provider-edit.ts";

type ProbeView = {
  a: YamlMap;
  providerIds: ReadonlySet<string> | undefined;
  sourceRows: YamlValue | undefined;
  overlay: YamlMap | undefined;
};

export function probeDocument(
  snapshot: string | undefined,
  harness: string | undefined,
): ProbeView & {
  snapshot: string | undefined;
  preText: string | undefined;
  bom: string;
  existed: boolean;
} {
  const bom = snapshot?.startsWith("\ufeff") === true ? "\ufeff" : "";
  const preText = snapshot?.slice(bom.length).replaceAll("\r\n", "\n");
  return {
    snapshot,
    preText,
    bom,
    existed: snapshot !== undefined,
    ...admitProbe(preText ?? "", harness),
  };
}

export function admitProbe(text: string, harness: string | undefined): ProbeView {
  let providerIds: ReadonlySet<string> | undefined;
  let sourceRows: YamlValue | undefined;
  let overlay: YamlMap | undefined;
  const a = admitAssetsMapping(
    text,
    (source) => {
      const scopes = source.get("harnesses");
      if (scopes !== undefined && !(scopes instanceof Map)) deferNow("invalid harnesses");
      const own = harness === undefined || scopes === undefined ? undefined : scopes.get(harness);
      if (own !== undefined && !(own instanceof Map)) deferNow("invalid harness overlay");
      overlay = own;
      sourceRows = source.get("providers");
      const overrides = own === undefined ? undefined : own.get("providers");
      if (overrides !== undefined && !(overrides instanceof Map))
        deferNow("invalid provider overlay");
      const prefs = own === undefined ? undefined : own.get("preferences");
      if (prefs !== undefined && !(prefs instanceof Map)) deferNow("invalid preferences overlay");
      if (prefs instanceof Map && (prefs.has("approved_fast") || prefs.has("approved_emergency")))
        deferNow("scoped approval lists");
      const view = effectiveAssets(source, harness);
      providerIds = view.providerIds;
      return scopedProviders(view.assets, harness);
    },
    { allowHarnesses: true, probe: true },
  );
  // ensure_assets appends an empty section if the literal header is missing.
  if (a.has("providers") && !splitLines(text).some((line) => line.startsWith("providers:")))
    deferNow("providers layout error");
  return { a, providerIds, sourceRows, overlay };
}

export function probeEditAssets(text: string): YamlMap {
  const source = parseYaml(text, { wholeDecimal: markDecimal });
  if (!(source instanceof Map)) deferNow("invalid edited assets");
  return source;
}

export function probeEditView(text: string | YamlMap, harness: string | undefined): YamlMap {
  const view = effectiveAssets(typeof text === "string" ? probeEditAssets(text) : text, harness);
  return scopedProviders(view.assets, harness);
}

function indexRows(rows: YamlValue | undefined): Map<string, YamlMap> {
  const byId = new Map<string, YamlMap>();
  if (!Array.isArray(rows)) return byId;
  for (const row of rows) {
    if (!(row instanceof Map)) continue;
    const id = row.get("id");
    if (typeof id === "string") byId.set(id, row);
  }
  return byId;
}

export function probeSaveRows(
  before: ProbeView,
  current: ProbeView,
  sampled: readonly string[],
): (id: string) => boolean {
  if (
    !isDeepStrictEqual(before.overlay, current.overlay) ||
    !isDeepStrictEqual(before.providerIds, current.providerIds)
  )
    deferNow("probe harness view changed");
  const oldRows = indexRows(before.sourceRows);
  const newRows = indexRows(current.sourceRows);
  const unchanged = (id: string) =>
    isDeepStrictEqual(oldRows.get(id), newRows.get(id)) &&
    resolvePoolId(before.a, id) === resolvePoolId(current.a, id);
  if (!sampled.every(unchanged)) deferNow("sampled provider changed");
  return unchanged;
}

export function checkResetInputs(
  before: ProbeView,
  current: ProbeView,
  observed: ReadonlySet<string>,
  unchanged: (id: string) => boolean,
): void {
  for (const key of ["approved_fast", "approved_emergency", "approvals.reset_drop_margin"])
    if (!isDeepStrictEqual(preference(before.a, key), preference(current.a, key)))
      deferNow("approval preferences changed");
  if (![...observed].every(unchanged)) deferNow("observed provider changed");
}

const ROW = pythonRegex(String.raw`^\s*-\s+id:`);

// A nested "- id:" can shadow a real pool in the line editor. Check the
// indentation, then exercise the same locator for every potential sample.
export function checkProbeLayout(
  lines: string[],
  a: YamlMap,
  targets: readonly YamlMap[],
  iso: string,
): void {
  const [start, end] = providersSpan(lines);
  if (start !== null) {
    let indent: number | undefined;
    for (const line of lines.slice(start + 1, end)) {
      if (!strip(stripComment(line)).startsWith("- ") && !ROW.test(line)) continue;
      indent ??= leadingIndent(line);
      if (ROW.test(line) && leadingIndent(line) !== indent) deferNow("ambiguous provider block");
    }
  }
  for (const target of targets) {
    const id = target.get("id");
    if (typeof id === "string") editProviderLines(lines, id, {}, iso, [], a);
  }
}

const DECIMAL = pythonRegex(
  String.raw`^[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[Ee][+-]?[0-9]+)?\Z`,
);
const BETWEEN_DIGITS = pythonRegex(String.raw`([0-9])_(?=[0-9])`, "g");

function invalidPercent(value: YamlValue | undefined): boolean {
  if (value === undefined || value === null || typeof value === "boolean") return false;
  if (typeof value === "number") return !Number.isFinite(value);
  if (typeof value !== "string") return true;
  const raw = strip(value).replace(BETWEEN_DIGITS, "$1");
  if (!ASCII.test(raw)) deferNow("group percentage needs Python");
  return !DECIMAL.test(raw) || !Number.isFinite(Number(raw));
}

function groupErrors(id: string, group: YamlValue): string[] {
  if (!(group instanceof Map)) return [];
  const name = group.get("name");
  if (name === undefined || name === null || name === "") return [];
  if (typeof name === "object") deferNow("group name needs Python");
  const label =
    typeof name === "boolean"
      ? name
        ? "True"
        : "False"
      : typeof name === "number"
        ? formatNumber(name)
        : name;
  const scope = `error: assets ${id} group ${label}: `;
  if (typeof name !== "string") return [scope + "name must be a string"];
  const errors = [];
  if (invalidPercent(group.get("used_percent")))
    errors.push(scope + "used_percent must be a finite number");
  const models = group.get("models");
  if (Array.isArray(models) && models.some((model) => typeof model !== "string"))
    errors.push(scope + "models must contain only strings");
  return errors;
}

export function checkProbeGroups(ps: readonly YamlMap[], given: string): void {
  const errors = ps.flatMap((p) => {
    const groups = p.get("groups");
    return Array.isArray(groups)
      ? groups.flatMap((g) => groupErrors(p.get("id") as string, g))
      : [];
  });
  if (errors.length)
    finish(
      handled(1, [
        ...errors,
        `action: correct the listed provider group fields in ${given}, then rerun probe`,
      ]),
    );
}

export function groupsToRecheck(
  visible: readonly YamlMap[],
  previous: readonly YamlMap[],
  observed: ReadonlySet<string>,
): YamlMap[] {
  // Already-published samples can contain a group name that our line editor
  // writes as a number. An unrelated edit does not invalidate that sample.
  const published = new Map(previous.map((p) => [p.get("id"), p.get("groups")]));
  return visible.filter((p) => {
    const id = p.get("id");
    return (
      typeof id !== "string" ||
      !observed.has(id) ||
      !isDeepStrictEqual(published.get(id), p.get("groups"))
    );
  });
}
