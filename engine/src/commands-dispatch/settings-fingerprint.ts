import type { PyJson } from "../commands/landing/forge/py-json.ts";
import { gateDigest } from "../commands/ledger/gate-rows.ts";
import { preference } from "../core/entry.ts";
import { isAscii } from "./pycompat.ts";
import { deferNow } from "./result.ts";
import type { VerifiedSettings } from "./settings-normalize.ts";
import type { Selection, SettingsScope as Scope } from "./settings-recovery.ts";

export type Binding = { run: string; worker: string | undefined; legacyReplay: boolean };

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
    [
      "expected",
      new Map<string, PyJson>([
        ["provider", expected.provider],
        ["model", expected.model],
        ["effort", expected.effort],
        ["service_tier", expected.service_tier],
      ]),
    ],
    [
      "reported",
      new Map<string, PyJson>([
        ["provider", reported.provider],
        ["model", reported.model],
        ["effort", reported.effort],
        ["service_tier", reported.service_tier],
      ]),
    ],
    ["harness", aliasHarness ?? null],
    ["spend", [approved("approved_fast"), approved("approved_emergency"), meteredPolicy]],
    ["metered_approved", metered],
  ]);
  if (binding !== undefined) {
    const evidence = new Map<string, PyJson>([
      ["run", binding.run || null],
      ["worker", binding.worker ?? null],
      ["executed", executed],
    ]);
    if (binding.legacyReplay) evidence.set("legacy_replay", true);
    inputs.set("binding", evidence);
  }
  if (edit !== undefined) inputs.set("model_avoid_edit", edit);
  if (effortChange !== undefined) inputs.set("effort_edit", effortChange);
  return gateDigest(inputs);
}
