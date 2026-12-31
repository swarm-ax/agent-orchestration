import type { PyJson, PyObject } from "../commands/landing/forge/py-json.ts";
import { gateDigest } from "../commands/ledger/gate-rows.ts";
import { preference } from "../core/entry.ts";
import { isAscii } from "./pycompat.ts";
import { deferNow } from "./result.ts";
import type { VerifiedSettings } from "./settings-normalize.ts";
import type { Selection, SettingsScope as Scope } from "./settings-recovery.ts";

export type Binding = { run: string; worker: string | undefined };

export function grants(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || !raw.every((item) => typeof item === "string" && isAscii(item)))
    deferNow("dispatch approval needs Python");
  return raw as string[];
}

export function holdDigest(
  { assets, aliasHarness }: Scope,
  expected: Selection,
  { reported, executed }: { reported: VerifiedSettings["reported"]; executed: string | null },
  metered: boolean,
  binding: Binding | undefined,
  edit: string | undefined,
  effortChange?: string,
): string {
  const pay = preference(assets, "pay_per_use") ?? null;
  const approved = (key: "approved_fast" | "approved_emergency"): PyJson => {
    const raw = preference(assets, key) ?? null;
    return raw === null ? null : grants(raw).map((target): PyJson => target);
  };
  const meteredPolicy =
    typeof pay === "string"
      ? pay
      : pay === null
        ? null
        : deferNow("dispatch metered preference needs Python");
  const inputs = new Map<string, PyJson>([
    ["expected", selectionMap(expected)],
    ["reported", selectionMap(reported)],
    ["harness", aliasHarness ?? null],
    ["spend", [approved("approved_fast"), approved("approved_emergency"), meteredPolicy]],
    ["metered_approved", metered],
  ]);
  if (binding !== undefined)
    inputs.set(
      "binding",
      selectionMap({ run: binding.run || null, worker: binding.worker ?? null, executed }),
    );
  if (edit !== undefined) inputs.set("model_avoid_edit", edit);
  if (effortChange !== undefined) inputs.set("effort_edit", effortChange);
  return gateDigest(inputs);
}

function selectionMap(selected: Record<string, string | null>): PyObject {
  const map = new Map<string, PyJson>();
  for (const [key, value] of Object.entries(selected)) {
    if (typeof value === "string") map.set(key, value);
    else map.set(key, null);
  }
  return map;
}
