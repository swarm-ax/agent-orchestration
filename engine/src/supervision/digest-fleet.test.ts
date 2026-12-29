// The exception digest at fleet scale (#615 S3c): the worst-case and typical digests for 100
// repositories, measured and checked against the numbers the docs publish.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import process from "node:process";
import { test } from "node:test";

import { DIGEST_KINDS, buildDigest, type DigestInput, type DigestRow } from "./entry.ts";

const BASE: Omit<DigestInput, "rows"> = {
  day: "2026-12-21",
  generatedAt: "2026-12-21T10:00:00.000Z",
  cursor: 0,
  cursorReset: false,
  cursorTruncated: false,
  dirs: 1,
  plans: 0,
  repos: 0,
  unobserved: 0,
  notes: [],
  topK: 20,
  maxTokens: 4000,
};

function row(over: Partial<DigestRow>): DigestRow {
  return {
    kind: "stalled",
    new: false,
    repo: "acme/web",
    plan: "plan",
    item: "I1",
    thread: "thread-1",
    owner: "owner-1",
    since: null,
    n: null,
    ...over,
  };
}

function digest(rows: DigestRow[], over: Partial<DigestInput> = {}) {
  const built = buildDigest({ ...BASE, ...over, rows });
  return {
    ...built,
    doc: JSON.parse(built.text) as { items: unknown[]; omitted: { count: number } },
  };
}

const worstThread = (index: number) => `${String(index).padStart(4, "0")}${"t".repeat(196)}`;

const BASELINE_KINDS = DIGEST_KINDS.filter((kind) => kind !== "waiting-external");

function fleetRows(repos: number, perRepo: number, worst: boolean): DigestRow[] {
  const rows: DigestRow[] = [];
  for (let index = 0; index < repos; index++)
    for (let item = 0; item < perRepo; item++)
      rows.push(
        row({
          kind: BASELINE_KINDS[(index + item) % BASELINE_KINDS.length] ?? "stalled",
          new: true,
          deferred: worst,
          repo: worst
            ? `${"o".repeat(38)}/${"r".repeat(37)}${String(index).padStart(4, "0")}`
            : `org${index % 7}/repo-${index}`,
          plan: worst ? `${"p".repeat(56)}${String(index).padStart(4, "0")}` : `plan-${index}`,
          item: worst ? `I${"9".repeat(38)}${item}` : `I${item + 1}`,
          thread: worst ? worstThread(index * perRepo + item) : `thread-${index}-${item}`,
          owner: worst ? "w".repeat(200) : `coordinator-${index % 14}`,
          since: "2026-12-21T09:12:00.000000+00:00",
          ...(worst && item === 0 ? { dir: "d".repeat(100) } : {}),
        }),
      );
  return rows;
}

function measure(label: string, built: ReturnType<typeof digest>) {
  const sample = {
    label,
    bytes: Buffer.byteLength(built.text),
    tokens: built.tokens,
    tokens_chars4: Math.ceil(built.text.length / 4),
    items: built.doc.items.length,
    omitted: built.doc.omitted.count,
  };
  const out = process.env.AO_DIGEST_MEASURE;
  if (out !== undefined && out !== "")
    writeFileSync(out, JSON.stringify(sample) + "\n", { flag: "a" });
  return sample;
}

void test("100 repos: the worst-case and typical digests stay within 4000 tokens", (t) => {
  const notes = Array.from({ length: 64 }, (_, index) => `${index} ${"€".repeat(200)}`);
  const header = {
    dirs: 64,
    plans: 100,
    repos: 100,
    unobserved: 100,
    notes,
    cursor: Number.MAX_SAFE_INTEGER,
  };
  const cases = [
    [
      "worst, top_k 20",
      digest(fleetRows(100, 3, true), { ...header, cursorReset: true, cursorTruncated: true }),
    ],
    ["worst, top_k 50", digest(fleetRows(100, 3, true), { ...header, topK: 50 })],
    [
      "typical, 37 exceptions",
      digest(fleetRows(37, 1, false), { plans: 100, repos: 100, unobserved: 3, cursor: 1842 }),
    ],
    ["quiet", digest([], { plans: 100, repos: 100, cursor: 1842 })],
  ] as const;
  const published = [
    { tokens: 3842, items: 14, omitted: 286 },
    { tokens: 3843, items: 14, omitted: 286 },
    { tokens: 1984, items: 20, omitted: 17 },
    { tokens: 145, items: 0, omitted: 0 },
  ];
  cases.forEach(([label, built], index) => {
    const sample = measure(label, built);
    t.diagnostic(JSON.stringify(sample));
    assert.ok(sample.tokens <= 4000, `${label}: ${sample.tokens}`);
    const { tokens, items, omitted } = sample;
    assert.deepEqual({ tokens, items, omitted }, published[index], `${label}: update the docs`);
  });
});
