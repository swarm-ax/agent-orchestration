import { text, type Flags } from "./argv.ts";
import { requestDigest } from "./defer-gate-digest.ts";
import {
  deferGatePorts,
  GATE_RECORD_WARNING,
  parseGateStamp,
  recordGate,
} from "./defer-gate-ports.ts";
import { assetsOf } from "./quota-hold-inputs.ts";
import type { SelectHost } from "./select-host.ts";
import type { RoutingEnv } from "./types.ts";

// Snapshot ranking inputs before committing. The gate index itself is read after
// the receipt, under its own lock, because another writer can create it meanwhile.
export function unboundGate(
  flags: Flags,
  host: SelectHost,
  env: RoutingEnv,
  repo: string,
  stamp: string,
): () => string[] {
  const request = new Map<string, unknown>([
    ["role", text(flags, "--role") || null],
    ["complexity", text(flags, "--complexity")],
    ["risk", text(flags, "--risk")],
    ["available", text(flags, "--available")],
    ["implementer", text(flags, "--implementer") || null],
    ["ui", false],
    ["fail_on_low", false],
  ]);
  const inputDigest = requestDigest(request, assetsOf(host, env).map, host.catalog, true);
  const now = parseGateStamp(stamp);
  return () => {
    const notes: string[] = [];
    try {
      const ports = deferGatePorts(host.ledger, { map: host.assets, text: "" }, env, notes);
      recordGate(
        { ...ports, plainIndex: true },
        {
          gate: "select",
          label: null,
          repo: () => repo,
          now: () => now,
          inputs: () => null,
          inputDigest,
          retryAfter: null,
          grants: new Map(),
        },
        null,
      );
    } catch {
      notes.push(GATE_RECORD_WARNING);
    }
    return notes;
  };
}
