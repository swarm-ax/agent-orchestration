import type { DatabaseSync } from "node:sqlite";

import type { StateStore } from "../state-store/entry.ts";
import { CLOSED, type CircuitStore, type PoolCircuit } from "./canary.ts";

function parseCircuit(pool: string, text: unknown): PoolCircuit {
  try {
    const raw = JSON.parse(String(text)) as PoolCircuit;
    const shape = ["CLOSED", "OPEN", "HALF_OPEN"].includes(raw.phase);
    const ints = [raw.cooldownUntilMs, raw.failures].every(Number.isSafeInteger);
    return shape && ints && (raw.ticket === null || raw.ticket.pool === pool) ? raw : CLOSED;
  } catch {
    return CLOSED;
  }
}

const SELECT = "SELECT state_json FROM provider_runtime_state WHERE provider_key = ?";
const UPSERT =
  "INSERT OR REPLACE INTO provider_runtime_state(provider_key, state_json, updated_at_ms) VALUES (?, ?, ?)";

export function createSqliteCircuitStore(store: StateStore): CircuitStore {
  const load = (db: DatabaseSync, pool: string) =>
    parseCircuit(pool, db.prepare(SELECT).get(`circuit:${pool}`)?.state_json);
  return {
    update(pool, nowMs, fn) {
      const unchanged = store.read((db) => {
        const current = load(db, pool);
        const step = fn(current);
        return step.state === current ? step : undefined;
      });
      if (unchanged !== undefined) return unchanged.result;
      return store.tx((db) => {
        const current = load(db, pool);
        const { state, result } = fn(current);
        if (state !== current)
          db.prepare(UPSERT).run(`circuit:${pool}`, JSON.stringify(state), nowMs);
        return result;
      });
    },
  };
}
