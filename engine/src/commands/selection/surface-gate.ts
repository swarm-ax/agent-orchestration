import { dirname, join } from "node:path";

import {
  exactInteger,
  isWholeDecimal,
  preference,
  type Policy,
  type YamlMap,
  type YamlValue,
} from "../../core/entry.ts";
import { utf8Io } from "../../host/text.ts";
import type { HostInput } from "../../host/types.ts";
import { PyFloat, PyInt, type PyJson } from "../landing/forge/py-json.ts";
import { repoAliases, repoKey } from "../landing/identity.ts";
import { writeCommandGate } from "../ledger/command-gate.ts";
import { indexedLedger } from "../ledger/gate-context.ts";
import { logCheckoutRepo } from "../ledger/log-repo.ts";
import { callerStamp, surfaceLocation } from "./surface-inputs.ts";

function conversationsAllowed(prefs: YamlMap, policy: Policy): boolean {
  return (
    preference(prefs, "new_conversations") === "allow" &&
    (policy.fields.get("Conversations") ?? "allow") === "allow" &&
    !policy.invalidFields.has("Conversations")
  );
}

function gatePreference(parent: object, key: string, value: YamlValue | undefined): PyJson {
  if (typeof value === "number") {
    const exact = exactInteger(parent, key);
    if (exact !== undefined) return new PyInt(exact);
    if (!Number.isInteger(value) || isWholeDecimal(parent, key)) return new PyFloat(value);
    return value === 0 ? 0 : value;
  }
  if (Array.isArray(value))
    return value.map((item, index) => gatePreference(value, String(index), item));
  if (value instanceof Map)
    return new Map(Array.from(value, ([name, item]) => [name, gatePreference(value, name, item)]));
  return value ?? null;
}

type SurfaceDecision = {
  conversation: boolean;
  triggers: boolean[];
  approved: boolean;
  repo: string | null;
  now: string;
};

export function surfaceGate(
  scope: HostInput,
  root: string,
  assets: { map: YamlMap; text: string },
  prefs: YamlMap,
  policy: Policy,
  { conversation, triggers, approved, repo, now }: SurfaceDecision,
): { ask: boolean; notes: string[] } {
  const ask = conversation && !approved && !conversationsAllowed(prefs, policy);
  const ledger =
    indexedLedger(scope) ?? (ask ? join(dirname(scope.assetsPath), "ledger.jsonl") : undefined);
  if (ledger === undefined) return { ask, notes: [] };
  utf8Io(scope.env);
  const stamp = now === "" && scope.env.TZ !== process.env.TZ ? callerStamp(scope.env) : now;
  const preferences = prefs.get("preferences");
  const pref = gatePreference(
    preferences instanceof Map ? preferences : prefs,
    "new_conversations",
    preference(prefs, "new_conversations"),
  );
  const aliases = repoAliases(prefs);
  const repoForGate = logCheckoutRepo(
    surfaceLocation(scope, root),
    (name) => aliases.get(name) ?? name,
    policy,
    false,
  );
  const key = repoKey(root);
  const notes = writeCommandGate(scope, ledger, {
    gate: "surface",
    label: repo,
    root,
    now: stamp,
    assets,
    resolvedRepo: repoForGate ?? aliases.get(key) ?? key,
    typedInputs: true,
    inputs: new Map<string, PyJson>([
      ["rules", triggers.map((fires): PyJson => fires)],
      ["preference", pref],
      ["policy", policy.fields.get("Conversations") ?? null],
    ]),
    ...(ask ? { hold: { reason: "conversation-approval" } } : {}),
    ...(approved && conversation ? { manual: "override" } : {}),
  });
  return { ask, notes };
}
