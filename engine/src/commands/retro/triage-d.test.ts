// Triage D retro ports (u3-triage-lane3.md). Clusters, consumer-ref checks, and multi-group held
// list ordering (heldGroups in dispatch-decide.ts) are now ported in this branch.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { parseYaml } from "../../core/yaml.ts";
import { decide, type Host } from "./dispatch-decide.ts";

const START = Date.parse("2026-12-01T00:00:00Z");
const MINUTE = 60_000;
const DAY = 86_400_000;

const iso = (ms: number): string => new Date(ms).toISOString().replace(".000Z", "+00:00");

const row = (event: string, ref: string, ms: number, extra: Record<string, unknown> = {}) => ({
  event,
  repo: "example",
  ref,
  ts: iso(ms),
  ...extra,
});

function withHost(run: (host: Host, write: (rows: readonly unknown[]) => void) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "retro-triage-d-"));
  const ledger = join(dir, "ledger.jsonl");
  const write = (rows: readonly unknown[]) =>
    writeFileSync(ledger, rows.map((entry) => JSON.stringify(entry) + "\n").join(""));
  try {
    run({ ledger, assets: "version: 1\n", aliases: new Map() }, write);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const atCap = (baseMs: number): Record<string, unknown>[] => [
  row("dispatch", "#10", baseMs - 60 * MINUTE),
  row("dispatch", "#11", baseMs - 60 * MINUTE),
  row("dispatch", "#12", baseMs - 60 * MINUTE),
];

const filing = (ref: string, severity: string) =>
  row("filing", ref, START - 120 * MINUTE, { severity });

const ask = (host: Host, ref: string, ms: number) =>
  decide(
    host,
    { repo: "example", ref, claim: undefined, orch: ["orch.py"] },
    { ts: iso(ms), now: ms },
  );

// tests.test_retro_overlay_precision.TestRetroOverlayPrecision.test_many_unclosed_nested_flow_starts_complete
await test("parseYaml completes 2000 unclosed nested flow starts and a 600-deep list", () => {
  const unclosed = Array.from({ length: 2000 }, (_, i) => " ".repeat(i) + "k: [x,\n").join("");
  assert.deepEqual(parseYaml(unclosed), new Map([["k", "[x,"]]));

  const deep = parseYaml(`x: ${"[".repeat(600)}0${"]".repeat(600)}`);
  assert.ok(deep instanceof Map);
  let value: unknown = deep.get("x");
  for (let i = 0; i < 600; i++) {
    assert.ok(Array.isArray(value));
    value = value[0];
  }
  assert.equal(value, 0);
});

// tests.test_retro_hold_window.TestRetroHoldWindow.test_dedupe_is_bounded_and_renews_on_severity_change
await test("hold dedupe is capped at 60 minutes and renews when severity changes", () => {
  withHost((host, write) => {
    const events: Record<string, unknown>[] = [...atCap(START), filing("#1", "P3")];
    const emitted: { event: unknown; ts: unknown; severity: unknown }[] = [];
    // P2 replaces P1 here because P1 is cap-exempt in decide() and emits dispatch-exempt.
    const steps: readonly [number, string][] = [
      [0, "P3"],
      [59, "P3"],
      [60, "P3"],
      [61, "P2"],
      [62, "P2"],
    ];
    for (const [minute, severity] of steps) {
      if (severity !== "P3") events.push(filing("#1", severity));
      write(events);
      const out = ask(host, "#1", START + minute * MINUTE);
      if (out.row !== undefined) {
        events.push(out.row);
        emitted.push({ event: out.row.event, ts: out.row.ts, severity: out.row.severity });
      }
    }
    assert.deepEqual(emitted, [
      { event: "dispatch-hold", ts: iso(START), severity: "P3" },
      { event: "dispatch-hold", ts: iso(START + 60 * MINUTE), severity: "P3" },
      { event: "dispatch-hold", ts: iso(START + 61 * MINUTE), severity: "P2" },
    ]);

    // A recorded hold_dedupe_minutes above 60 is still bounded to 60 minutes.
    const overCapped = [
      ...atCap(START),
      row("dispatch-hold", "#1", START, { severity: "P3", hold_dedupe_minutes: 120 }),
    ];
    write(overCapped);
    assert.equal(ask(host, "#1", START + 59 * MINUTE).row, undefined);
    assert.equal(ask(host, "#1", START + 60 * MINUTE).row?.event, "dispatch-hold");
  });
});

// tests.test_retro_hold_window.TestRetroHoldWindow.test_shorter_policy_preserves_retries_covered_by_the_recorded_window
await test("recorded hold_dedupe_minutes extends the retained hold rolling window", () => {
  withHost((host, write) => {
    const inside = START + DAY + 30 * MINUTE;
    const expired = START + DAY + 60 * MINUTE;
    const base = [row("dispatch-hold", "#1", START, { severity: "P3", hold_dedupe_minutes: 60 })];
    write([...base, ...atCap(inside)]);
    // While #1 is inside DAY + recorded 60m, #2 sees both held groups in priority order.
    const insideOut = ask(host, "#2", inside);
    assert.ok(insideOut.lines.join("\n").includes("cap holds in priority order: #1 (P3), #2 (P3)"));

    write([...base, ...atCap(expired)]);
    // At the exact boundary (START + DAY + 60m), #1 ages out and #2 is handled alone.
    const out = ask(host, "#2", expired);
    assert.equal(out.row?.event, "dispatch-hold");
    assert.equal(out.row.ref, "#2");
    assert.ok(!out.lines.join("\n").includes("cap holds in priority order:"));

    // Non-60 recorded window (30m) proves the exact recorded value is used, not hardcoded 60m.
    const shortBase = [
      row("dispatch-hold", "#1", START, { severity: "P3", hold_dedupe_minutes: 30 }),
    ];
    write([...shortBase, ...atCap(START + DAY + 29 * MINUTE)]);
    const shortInside = ask(host, "#2", START + DAY + 29 * MINUTE);
    assert.ok(
      shortInside.lines.join("\n").includes("cap holds in priority order: #1 (P3), #2 (P3)"),
    );
    write([...shortBase, ...atCap(START + DAY + 30 * MINUTE)]);
    const shortExpired = ask(host, "#2", START + DAY + 30 * MINUTE);
    assert.equal(shortExpired.row?.event, "dispatch-hold");
    assert.ok(!shortExpired.lines.join("\n").includes("cap holds in priority order:"));
  });
});
