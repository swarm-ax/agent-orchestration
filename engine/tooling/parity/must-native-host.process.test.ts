import assert from "node:assert/strict";
import { existsSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import test from "node:test";

import {
  loadArchiveSummary,
  persistArchiveSummaries,
  type LedgerSummarySpec,
} from "../../src/host/ledger-cache.ts";
import { prepareHost, setUp } from "./must-native-host.ts";

void test("restored fixture archives stay too fresh for the ledger summary cache", (t) => {
  const { root, env } = setUp();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const host = prepareHost(root, env.PATH);
  const home = join(root, "box/home");
  const archive = join(home, ".config/agent-orchestration/ledger.jsonl.archive-0000000000000001");
  const engine = { file: process.execPath, lead: ["-e", ""] };
  const spec: LedgerSummarySpec = { strict: true, keptEvents: [], unrankedEvents: [] };

  for (const delay of [0n, 3_000_000_000n]) {
    const { done } = host(engine, ["--"], env);
    assert.equal(done.status, 0, done.stderr);
    const { ctimeNs } = statSync(archive, { bigint: true });
    const clock = { nowNs: () => ctimeNs + delay };
    const { pending } = loadArchiveSummary(archive, spec, env, clock);
    assert.ok(pending);
    assert.equal(persistArchiveSummaries([pending], env, clock), 0);
    assert.equal(existsSync(join(home, ".cache")), false);
  }
});
