// The error-kind × mode × waiter matrix in ~/.local/share/gate-architecture/607-reconcile/cases.md
// (rows M1-M48, A1 review r2 R2-1). Two readers X (the subject) and Y share one held read of ref 2;
// refs 1 and 3 answer at once, and in board mode ref 3 is answered from fresh cache instead.
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";

import type { ObserveMode, ObserveOptions } from "./batch-observer-query.ts";
import { BatchObserver, BurstShaper, ForgeClient, ForgeRateLimitError } from "./entry.ts";

type Kind = "reader-abort" | "deadline" | "forge-error" | "429" | "non-json" | "network";
const kinds: readonly Kind[] = [
  "reader-abort",
  "deadline",
  "forge-error",
  "429",
  "non-json",
  "network",
];
const repo = "acme/widgets";
const node = (n: number) =>
  JSON.stringify({
    data: {
      repository: { [`r${n}`]: { pullState: "OPEN", headRefOid: "sha", files: { nodes: [] } } },
    },
  });

/** Refs 1 and 3 answer at once; ref 2 waits for `release(kind)` or its request's abort. */
function forge() {
  const held: { signal: AbortSignal | undefined; settle: (kind: Kind | "ok") => void }[] = [];
  const reply = (status: number, body: string, headers: Record<string, string> = {}) =>
    new Response(body, { status, headers: { "Content-Type": "application/json", ...headers } });
  const fetchImpl: typeof fetch = (_url, init) => {
    const body = typeof init?.body === "string" ? init.body : "";
    const n = [1, 2, 3].find((ref) => body.includes(`r${ref}:`)) ?? 0;
    if (n !== 2) return Promise.resolve(reply(200, node(n)));
    return new Promise<Response>((resolve, reject) => {
      const signal = init?.signal ?? undefined;
      signal?.addEventListener("abort", () => reject(new Error("fetch aborted")));
      held.push({
        signal,
        settle: (kind) => {
          if (kind === "ok") resolve(reply(200, node(2)));
          else if (kind === "forge-error") resolve(reply(502, "{}"));
          else if (kind === "429") resolve(reply(429, "{}", { "retry-after": "30" }));
          else if (kind === "non-json") resolve(reply(200, "<html>"));
          else reject(new TypeError("fetch failed"));
        },
      });
    });
  };
  return { held, fetchImpl };
}

type Outcome = { status: "pending" | "ok" | "error"; refs?: number[]; error?: unknown };
function watch(promise: Promise<{ items: readonly { number: number }[] }>): Outcome {
  const outcome: Outcome = { status: "pending" };
  promise.then(
    ({ items }) => Object.assign(outcome, { status: "ok", refs: items.map((item) => item.number) }),
    (error: unknown) => Object.assign(outcome, { status: "error", error }),
  );
  return outcome;
}
const ticks = async () => {
  for (let i = 0; i < 8; i++) await setImmediate();
};

function setup(t: TestContext) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const fake = forge();
  const shaper = new BurstShaper<() => void>({ capacity: 8, maxRate: 8 });
  const client = new ForgeClient({ fetchImpl: fake.fetchImpl, shaper });
  const observer = new BatchObserver({ client, maxBatchSize: 1 });
  observer.seedCache([{ repo, number: 3, state: "open", stale: false, fetchedAtMs: Date.now() }]);
  return { fake, observer };
}

/** What a land-check that read the failed request rejects with, per forge failure. */
const forgeError: Record<
  Exclude<Kind, "reader-abort" | "deadline">,
  (error: unknown) => boolean
> = {
  "forge-error": (error) => error instanceof Error && error.message.includes("HTTP 502"),
  "429": (error) => error instanceof ForgeRateLimitError,
  "non-json": (error) => error instanceof Error && error.message.includes("Invalid forge JSON"),
  network: (error) => error instanceof Error && error.message.includes("Forge request failed"),
};

type Cell = { kind: Kind; mode: ObserveMode; own: boolean; first: boolean };
const cells: Cell[] = [];
for (const kind of kinds)
  for (const mode of ["board", "land-check"] as const)
    for (const own of [true, false])
      for (const first of [true, false]) cells.push({ kind, mode, own, first });

function expectations({ kind, mode, own }: Cell) {
  const full = { status: "ok", refs: [1, 2, 3] };
  const partial = { status: "ok", refs: [1, 3] };
  if (kind === "reader-abort")
    return own ? { x: "own-reason", y: full } : { x: full, y: "own-reason" };
  if (kind === "deadline") return { x: mode === "board" ? partial : "deadline-reason", y: full };
  return mode === "board" ? { x: partial, y: partial } : { x: "forge", y: "forge" };
}

type Want = ReturnType<typeof expectations>["x"];
function check(
  cell: Cell,
  who: "x" | "y",
  want: Want,
  got: Outcome,
  reasons: Record<string, Error>,
) {
  if (want === "own-reason") assert.deepEqual(got, { status: "error", error: reasons[who] }, who);
  else if (want === "deadline-reason")
    assert.equal((got.error as Error | undefined)?.message, "deadline", who);
  else if (want === "forge") {
    assert.equal(got.status, "error", who);
    const matches = forgeError[cell.kind as keyof typeof forgeError];
    assert.equal(matches(got.error), true, `${who}: ${String(got.error)}`);
  } else assert.deepEqual(got, want, who);
}

for (const [index, cell] of cells.entries()) {
  const id = `M${index + 1}`;
  const name = `${id}: ${cell.kind}, ${cell.mode}, X ${cell.own ? "with" : "without"} its own signal, X joins ${cell.first ? "first" : "last"}`;
  void test(name, async (t) => {
    const { fake, observer } = setup(t);
    const [xs, ys, deadline] = [
      new AbortController(),
      new AbortController(),
      new AbortController(),
    ];
    const xOptions: ObserveOptions = {
      mode: cell.mode,
      ...(cell.own ? { signal: xs.signal } : {}),
      ...(cell.kind === "deadline" ? { deadline: deadline.signal } : {}),
    };
    const targets = [1, 2, 3].map((number) => ({ repo, number }));
    const start = (who: "x" | "y") =>
      watch(
        observer.observe(targets, who === "x" ? xOptions : { mode: cell.mode, signal: ys.signal }),
      );
    const outcomes = {} as Record<"x" | "y", Outcome>;
    for (const who of cell.first ? (["x", "y"] as const) : (["y", "x"] as const))
      outcomes[who] = start(who);
    await ticks();
    assert.equal(fake.held.length, 1, "X and Y share one read of ref 2");
    const reasons = { x: new Error("X leaves"), y: new Error("Y leaves") };
    if (cell.kind === "reader-abort" && cell.own) xs.abort(reasons.x);
    else if (cell.kind === "reader-abort") ys.abort(reasons.y);
    else if (cell.kind === "deadline") deadline.abort(new Error("deadline"));
    await ticks();
    const leaving = cell.kind === "reader-abort" || cell.kind === "deadline";
    if (leaving)
      assert.equal(fake.held[0]?.signal?.aborted, false, "the other reader keeps the read");
    fake.held[0]?.settle(leaving ? "ok" : cell.kind);
    await ticks();
    const expected = expectations(cell);
    for (const who of ["x", "y"] as const) check(cell, who, expected[who], outcomes[who], reasons);
    for (const signal of [xs.signal, ys.signal, deadline.signal])
      assert.equal(getEventListeners(signal, "abort").length, 0, "no listener is left");
  });
}
