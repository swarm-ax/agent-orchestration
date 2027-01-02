import assert from "node:assert/strict";
import { test } from "node:test";

import {
  isCertifiedBlobsWarningException,
  type CertifiedBlobsWarningDifference,
  type JsonRow,
} from "./r4a-exceptions.ts";

const BASE = "a".repeat(40);
const HEAD = "b".repeat(40);

void test("D-certified-blobs-warning accepts all 11 closed causes and rejects QUIET, unknown, altered, stdout, byte/order, and ineligible diffs", () => {
  const repair =
    "the round stands and its blobs stay uncertified; check or rebuild the state store, and a later clean round certifies them";
  const line = (cause: string) => `certified blobs not recorded (${cause}); ${repair}\n`;
  const row: JsonRow = {
    event: "review-round",
    repo: "orchard",
    ref: "github.com/acme/orchard#7",
    run_id: "r1",
    result: "clean",
    dirty: false,
    base: BASE,
    head: HEAD,
  };
  const reorderedRow: JsonRow = {
    head: HEAD,
    base: BASE,
    dirty: false,
    result: "clean",
    run_id: "r1",
    ref: "github.com/acme/orchard#7",
    repo: "orchard",
    event: "review-round",
  };
  const rawRow = JSON.stringify(row);
  const reorderedRawRow = JSON.stringify(reorderedRow);
  const writes = ["ledger.jsonl", "ledger.jsonl.gates.json"];
  const files = { "ledger.jsonl": `${rawRow}\n`, "ledger.jsonl.gates.json": '{"k":{"v":1}}' };
  const stdout = "round: 1/3\naction: review complete\n";
  const mk = (
    cause: string,
    over: Partial<CertifiedBlobsWarningDifference> = {},
  ): CertifiedBlobsWarningDifference => ({
    python: { exit: 0, stdout, stderr: "", rows: [row], rawRows: [rawRow], writes, files },
    engine: {
      exit: 0,
      stdout,
      stderr: line(cause),
      rows: [row],
      rawRows: [rawRow],
      writes,
      files,
    },
    oracle: { exit: 0, stdout, stderr: "", rawRows: [rawRow], writes, files },
    cause,
    certification: { replayed: false },
    ...over,
  });
  const allowed = [
    "the git range failed",
    "the round's reviews could not be read",
    "the state store cannot be opened",
    "the state store write failed",
    "the state store has a newer or unknown schema",
    "the state store is locked",
    "the state store predates the lineage tables",
    "the state store failed",
    "the clock failed",
    "a changed path is not UTF-8",
    "lineage is off",
  ] as const;
  for (const cause of allowed)
    assert.equal(isCertifiedBlobsWarningException(mk(cause)), true, cause);

  const ok = mk("the git range failed");
  const idRow: JsonRow = { ...row, implementer: "claude-opus-5-5", model: "gpt-6-2-sol" };
  const idRaw = Buffer.from(JSON.stringify(idRow), "utf8");
  const idFiles = { "ledger.jsonl": `${JSON.stringify(idRow)}\n` };
  assert.equal(
    isCertifiedBlobsWarningException({
      python: {
        exit: 0,
        stdout,
        stderr: "",
        rows: [idRow],
        rawRows: [idRaw],
        rawStdout: Buffer.from(stdout, "utf8"),
        rawStderr: Buffer.alloc(0),
        writes: ["ledger.jsonl"],
        rawFiles: { "ledger.jsonl": Buffer.from(idFiles["ledger.jsonl"], "utf8") },
      },
      engine: {
        exit: 0,
        stdout,
        stderr: line("the git range failed"),
        rows: [idRow],
        rawRows: [idRaw],
        rawStdout: Buffer.from(stdout, "utf8"),
        rawStderr: Buffer.from(line("the git range failed"), "utf8"),
        writes: ["ledger.jsonl"],
        rawFiles: { "ledger.jsonl": Buffer.from(idFiles["ledger.jsonl"], "utf8") },
      },
      oracle: {
        exit: 0,
        stdout,
        stderr: "",
        rawRows: [idRaw],
        rawStdout: Buffer.from(stdout, "utf8"),
        rawStderr: Buffer.alloc(0),
        writes: ["ledger.jsonl"],
        rawFiles: { "ledger.jsonl": Buffer.from(idFiles["ledger.jsonl"], "utf8") },
      },
      cause: "the git range failed",
      certification: {
        replayed: false,
        independence: { authors: new Set<string>(), verifies: () => true },
      },
    }),
    true,
    "judged independence with raw Uint8Array bytes",
  );

  const quietAndBogus = [
    "AO_NO_DAEMON=1 turns lineage off",
    "AO_ENGINE=python turns lineage off",
    "no state store is configured",
    "",
    "the state store read failed",
    "unknown cause",
    "/tmp/leak.db",
  ];
  for (const cause of quietAndBogus)
    assert.equal(isCertifiedBlobsWarningException(mk(cause)), false, `reject cause: ${cause}`);

  const withRow = (
    r: JsonRow,
    certification: CertifiedBlobsWarningDifference["certification"] = { replayed: false },
  ): CertifiedBlobsWarningDifference => {
    const raw = JSON.stringify(r);
    const f = { ...files, "ledger.jsonl": `${raw}\n` };
    return {
      ...ok,
      python: { ...ok.python, rows: [r], rawRows: [raw], files: f },
      engine: { ...ok.engine, rows: [r], rawRows: [raw], files: f },
      oracle: { ...ok.oracle, rawRows: [raw], files: f },
      certification,
    };
  };
  const priorFinding: JsonRow = {
    event: "review-round",
    repo: "orchard",
    ref: "github.com/acme/orchard#7",
    run_id: "r0",
    result: "findings",
    finding_classes: { security: 1 },
    dirty: false,
    base: BASE,
    head: HEAD,
  };
  const extraRow: JsonRow = { event: "note", repo: "orchard", ref: "github.com/acme/orchard#7" };
  const bad: readonly (readonly [string, CertifiedBlobsWarningDifference])[] = [
    ["mismatched cause", { ...ok, engine: { ...ok.engine, stderr: line("the clock failed") } }],
    [
      "altered repair text",
      {
        ...ok,
        engine: { ...ok.engine, stderr: line("the git range failed").replace("clean ", "") },
      },
    ],
    [
      "missing newline",
      { ...ok, engine: { ...ok.engine, stderr: line("the git range failed").slice(0, -1) } },
    ],
    [
      "duplicate warning",
      { ...ok, engine: { ...ok.engine, stderr: line("the git range failed").repeat(2) } },
    ],
    [
      "stdout instead of stderr",
      {
        ...ok,
        engine: { ...ok.engine, stderr: "", stdout: stdout + line("the git range failed") },
      },
    ],
    ["exit mismatch", { ...ok, engine: { ...ok.engine, exit: 1 } }],
    ["row count mismatch", { ...ok, engine: { ...ok.engine, rows: [], rawRows: [] } }],
    [
      "result mismatch",
      {
        ...ok,
        engine: {
          ...ok.engine,
          rows: [{ ...row, result: "findings" }],
          rawRows: [JSON.stringify({ ...row, result: "findings" })],
        },
      },
    ],
    ["extra write", { ...ok, engine: { ...ok.engine, writes: [...writes, "extra.json"] } }],
    [
      "mutated file bytes",
      { ...ok, engine: { ...ok.engine, files: { ...files, "ledger.jsonl.gates.json": "{}" } } },
    ],
    ["forge call", { ...ok, engine: { ...ok.engine, forge: "gh pr view" } }],
    ["altered oracle stdout", { ...ok, python: { ...ok.python, stdout: "altered\n" } }],
    [
      "non-empty oracle stderr",
      {
        ...ok,
        python: { ...ok.python, stderr: "warn\n" },
        oracle: { ...ok.oracle, stderr: "warn\n" },
      },
    ],
    ["F1 reordered row keys", { ...ok, engine: { ...ok.engine, rows: [reorderedRow] } }],
    [
      "F1 reordered rawRows keys",
      { ...ok, engine: { ...ok.engine, rows: [reorderedRow], rawRows: [reorderedRawRow] } },
    ],
    [
      "F1 rawRows whitespace diff",
      { ...ok, engine: { ...ok.engine, rawRows: [rawRow.replace(":", ": ")] } },
    ],
    [
      "F1 rawRows Uint8Array diff",
      { ...ok, engine: { ...ok.engine, rawRows: [Buffer.from(reorderedRawRow, "utf8")] } },
    ],
    [
      "F1 reordered writes",
      { ...ok, engine: { ...ok.engine, writes: ["ledger.jsonl.gates.json", "ledger.jsonl"] } },
    ],
    [
      "F1 reordered JSON keys in files",
      {
        ...ok,
        engine: { ...ok.engine, files: { ...files, "ledger.jsonl": `${reorderedRawRow}\n` } },
      },
    ],
    [
      "F1 rawStdout byte mismatch",
      {
        ...ok,
        python: { ...ok.python, rawStdout: Buffer.from(stdout, "utf8") },
        oracle: { ...ok.oracle, rawStdout: Buffer.from(stdout, "utf8") },
        engine: { ...ok.engine, rawStdout: Buffer.from(stdout + " ", "utf8") },
      },
    ],
    [
      "F1 rawStderr byte mismatch",
      {
        ...ok,
        python: { ...ok.python, rawStderr: Buffer.alloc(0) },
        oracle: { ...ok.oracle, rawStderr: Buffer.alloc(0) },
        engine: { ...ok.engine, rawStderr: Buffer.from("wrong\n", "utf8") },
      },
    ],
    [
      "F1 asymmetric rawStderr presence",
      {
        ...ok,
        python: { ...ok.python, rawStderr: Buffer.alloc(0) },
        oracle: { ...ok.oracle, rawStderr: Buffer.alloc(0) },
      },
    ],
    [
      "F2 empty rows",
      {
        ...ok,
        python: { ...ok.python, rows: [], rawRows: [] },
        engine: { ...ok.engine, rows: [], rawRows: [] },
        oracle: { ...ok.oracle, rawRows: [] },
      },
    ],
    [
      "F2 extra non-round row alongside round",
      {
        ...ok,
        python: {
          ...ok.python,
          rows: [row, extraRow],
          rawRows: [rawRow, JSON.stringify(extraRow)],
        },
        engine: {
          ...ok.engine,
          rows: [row, extraRow],
          rawRows: [rawRow, JSON.stringify(extraRow)],
        },
        oracle: { ...ok.oracle, rawRows: [rawRow, JSON.stringify(extraRow)] },
      },
    ],
    ["F2 replayed round", { ...ok, certification: { replayed: true } }],
    ["F2 non-review-round event", withRow({ ...row, event: "self-review" })],
    ["F2 findings result", withRow({ ...row, result: "findings" })],
    ["F2 nonblocking findings on clean", withRow({ ...row, finding_classes: { "follow-up": 1 } })],
    ["F2 cap_decision", withRow({ ...row, cap_decision: "land" })],
    ["F2 unexecuted field", withRow({ ...row, unexecuted: false })],
    ["F2 dirty=true", withRow({ ...row, dirty: true })],
    [
      "F2 dirty missing",
      withRow({
        event: "review-round",
        repo: "orchard",
        ref: "github.com/acme/orchard#7",
        run_id: "r1",
        result: "clean",
        base: BASE,
        head: HEAD,
      }),
    ],
    ["F2 short head SHA", withRow({ ...row, head: "deadbeef" })],
    ["F2 empty base", withRow({ ...row, base: "" })],
    [
      "F2 open findings from earlier round",
      withRow(row, { replayed: false, priorRows: [priorFinding] }),
    ],
    ["F2 unjudged independence (no catalog)", withRow(idRow)],
    [
      "F2 disqualified/author run",
      withRow(idRow, {
        replayed: false,
        independence: { authors: new Set(["r1"]), verifies: () => true },
      }),
    ],
    ["F2 non-string repo", withRow({ ...row, repo: 42 })],
    [
      "F2 non-zero exit on all sides",
      {
        ...ok,
        python: { ...ok.python, exit: 1 },
        engine: { ...ok.engine, exit: 1 },
        oracle: { ...ok.oracle, exit: 1 },
      },
    ],
    [
      "F2 incomplete coverage (unbacked delta_from)",
      withRow({ ...row, delta_from: "c".repeat(40) }),
    ],
  ];
  for (const [label, item] of bad)
    assert.equal(isCertifiedBlobsWarningException(item), false, label);
});

void test("D-certified-blobs-warning rejects absent-vs-empty and wrong-type fields on all three sides", () => {
  const repair =
    "the round stands and its blobs stay uncertified; check or rebuild the state store, and a later clean round certifies them";
  const stderr = `certified blobs not recorded (the git range failed); ${repair}\n`;
  const row: JsonRow = {
    event: "review-round",
    repo: "orchard",
    ref: "github.com/acme/orchard#7",
    run_id: "r1",
    result: "clean",
    dirty: false,
    base: BASE,
    head: HEAD,
  };
  const rawRow = JSON.stringify(row);
  const stdout = "round: 1/3\naction: review complete\n";
  const writes = ["ledger.jsonl"];
  const clean: CertifiedBlobsWarningDifference = {
    python: { exit: 0, stdout, stderr: "", rows: [row], rawRows: [rawRow], writes },
    engine: { exit: 0, stdout, stderr, rows: [row], rawRows: [rawRow], writes },
    oracle: { exit: 0, stdout, stderr: "", rawRows: [rawRow], writes },
    cause: "the git range failed",
    certification: { replayed: false },
  };
  assert.equal(isCertifiedBlobsWarningException(clean), true, "baseline without optional fields");

  const sides = ["python", "engine", "oracle"] as const;
  const patchSide = (
    base: CertifiedBlobsWarningDifference,
    side: (typeof sides)[number],
    patch: Record<string, unknown>,
  ) => ({ ...base, [side]: { ...base[side], ...patch } }) as CertifiedBlobsWarningDifference;
  const patchAll = (base: CertifiedBlobsWarningDifference, patch: Record<string, unknown>) =>
    ({
      ...base,
      python: { ...base.python, ...patch },
      engine: { ...base.engine, ...patch },
      oracle: { ...base.oracle, ...patch },
    }) as CertifiedBlobsWarningDifference;

  for (const side of sides) {
    assert.equal(
      isCertifiedBlobsWarningException(patchSide(clean, side, { files: {} })),
      false,
      `${side} files:{} vs absent`,
    );
    assert.equal(
      isCertifiedBlobsWarningException(patchSide(clean, side, { files: undefined })),
      false,
      `${side} files:undefined vs absent`,
    );
    assert.equal(
      isCertifiedBlobsWarningException(patchSide(clean, side, { rawFiles: {} })),
      false,
      `${side} rawFiles:{} vs absent`,
    );
    assert.equal(
      isCertifiedBlobsWarningException(patchSide(clean, side, { rawFiles: undefined })),
      false,
      `${side} rawFiles:undefined vs absent`,
    );
    assert.equal(
      isCertifiedBlobsWarningException(patchSide(clean, side, { forge: "" })),
      false,
      `${side} forge:"" vs absent`,
    );
    assert.equal(
      isCertifiedBlobsWarningException(patchSide(clean, side, { forge: undefined })),
      false,
      `${side} forge:undefined vs absent`,
    );
    assert.equal(
      isCertifiedBlobsWarningException(patchSide(clean, side, { rawStdout: undefined })),
      false,
      `${side} rawStdout:undefined vs absent`,
    );
  }

  const wrongTypes: readonly (readonly [string, unknown])[] = [
    ["files: null", patchAll(clean, { files: null })],
    ["files: array", patchAll(clean, { files: [] })],
    ["files: number", patchAll(clean, { files: 123 })],
    ["files: string", patchAll(clean, { files: "x" })],
    ["files: Uint8Array", patchAll(clean, { files: new Uint8Array([1]) })],
    ["files: undefined value", patchAll(clean, { files: { a: undefined } })],
    ["files: Uint8Array value", patchAll(clean, { files: { a: Buffer.from("x") } })],
    [
      "files: undefined value vs empty string",
      patchSide(patchAll(clean, { files: { a: "" } }), "engine", { files: { a: undefined } }),
    ],
    ["rawFiles: null", patchAll(clean, { rawFiles: null })],
    ["rawFiles: array", patchAll(clean, { rawFiles: [] })],
    ["rawFiles: number", patchAll(clean, { rawFiles: 123 })],
    ["rawFiles: string", patchAll(clean, { rawFiles: "x" })],
    ["rawFiles: undefined value", patchAll(clean, { rawFiles: { a: undefined } })],
    ["rawFiles: number value", patchAll(clean, { rawFiles: { a: 42 } })],
    ["rawStdout: null", patchAll(clean, { rawStdout: null })],
    ["rawStdout: string", patchAll(clean, { rawStdout: stdout })],
    ["rawStdout: array", patchAll(clean, { rawStdout: [] })],
    ["rawStdout: number", patchAll(clean, { rawStdout: 7 })],
    ["rawStderr: null", patchAll(clean, { rawStderr: null })],
    [
      "rawStderr: string",
      patchSide(patchAll(clean, { rawStderr: "" }), "engine", { rawStderr: stderr }),
    ],
    ["rawStderr: array", patchAll(clean, { rawStderr: [] })],
    ["rawStderr: number", patchAll(clean, { rawStderr: 7 })],
    ["rawRows: null", patchAll(clean, { rawRows: null })],
    ["rawRows: string", patchAll(clean, { rawRows: rawRow })],
    ["rawRows: number element", patchAll(clean, { rawRows: [123] })],
    ["rawRows: null element", patchAll(clean, { rawRows: [null] })],
    ["writes: null", patchAll(clean, { writes: null })],
    ["writes: string", patchAll(clean, { writes: "ledger.jsonl" })],
    ["writes: number", patchAll(clean, { writes: 1 })],
    ["writes: number element", patchAll(clean, { writes: [123] })],
    ["forge: null", patchAll(clean, { forge: null })],
    ["forge: number", patchAll(clean, { forge: 123 })],
    ["certification: null", { ...clean, certification: null }],
    ["certification.replayed: string", { ...clean, certification: { replayed: "false" } }],
    [
      "certification.options: null",
      { ...clean, certification: { replayed: false, options: null } },
    ],
    [
      "certification.priorRows: null",
      { ...clean, certification: { replayed: false, priorRows: null } },
    ],
    [
      "certification.priorRows: non-object",
      { ...clean, certification: { replayed: false, priorRows: [123] } },
    ],
    [
      "certification.coverage: null",
      { ...clean, certification: { replayed: false, coverage: null } },
    ],
    [
      "certification.independence: array authors",
      {
        ...clean,
        certification: { replayed: false, independence: { authors: [], verifies: () => true } },
      },
    ],
  ];
  for (const [label, item] of wrongTypes)
    assert.equal(
      isCertifiedBlobsWarningException(item as CertifiedBlobsWarningDifference),
      false,
      label,
    );
});
