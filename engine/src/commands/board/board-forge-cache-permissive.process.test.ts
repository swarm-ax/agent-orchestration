import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  ALPHA,
  assertParity,
  flowReply,
  forge,
  ghStub,
  NOW,
  openStates,
  plan,
  PREFERENCE,
  row,
  runPair,
} from "../../../tooling/parity/board-reconcile-fixture.ts";
import { decodeForgeCache } from "../../backlog/forge-cache.ts";
import { isoMicros } from "../prod-check/time.ts";

const PLAIN = "version: 1\n";
const MODES = [
  ["PLAIN", ["--reconcile", "--now", NOW], PLAIN],
  ["PREFERENCE", ["--now", NOW], PREFERENCE],
] as const;

void test("corrupt JSON forge cache reads as empty in PLAIN and PREFERENCE", () => {
  const gh = forge(openStates("2026-03-01T00:00:00Z"), flowReply("2026-03-01T00:00:00Z"));
  for (const [mode, args, assets] of MODES) {
    assertParity([...args], { assets, cache: "{not json", plans: ALPHA, gh }, `${mode} corrupt`);
  }
});

void test("non-object JSON roots read as empty in PLAIN and PREFERENCE", () => {
  const gh = forge(openStates("2026-03-01T00:00:00Z"), flowReply("2026-03-01T00:00:00Z"));
  for (const raw of ["[]", '"str"', "123", "null"]) {
    for (const [mode, args, assets] of MODES) {
      assertParity([...args], { assets, cache: raw, plans: ALPHA, gh }, `${mode} root=${raw}`);
    }
  }
});

void test("signature_unverified uses Python truthiness in PLAIN and PREFERENCE", () => {
  const gh = forge(openStates("2026-03-01T00:00:00Z"), flowReply("2026-03-01T00:00:00Z"));
  const nowMicros = Date.parse(NOW) * 1000;
  for (const [flag, expectedIndexed] of [
    [1, false],
    [0, true],
    ["", true],
    ["yes", false],
    [null, true],
  ] as const) {
    const cache = JSON.stringify({
      "acme/widgets": {
        "1": {
          state: "open",
          ts: "2026-03-20T11:55:00+00:00",
          created_at: "2026-03-01T00:00:00Z",
          signatures: [],
          signature_unverified: flag,
        },
        "42": {
          state: "closed",
          ts: "2026-03-20T11:55:00+00:00",
          closed_at: "2026-03-18T12:00:00+00:00",
          signatures: ["tool:fail:sig-unverified"],
          signature_unverified: flag,
        },
      },
    });
    const decoded = decodeForgeCache(new TextEncoder().encode(cache), nowMicros, 1800);
    assert.equal(
      decoded.closedSignatures.has("tool:fail:sig-unverified"),
      expectedIndexed,
      `decodeForgeCache signature_unverified=${JSON.stringify(flag)}`,
    );
    for (const [mode, args, assets] of MODES) {
      assertParity(
        [...args],
        { assets, cache, plans: ALPHA, gh },
        `${mode} signature_unverified=${JSON.stringify(flag)}`,
      );
    }
  }
});

void test("signature_unverified: 1 stale cache parity (non-fault; ENOSPC on rename #2 is PR 2)", () => {
  // Non-fault parity check for PR 1. Injecting ENOSPC on the 2nd rename hits the
  // sequential 4-phase difference owned by PR 2 (Control #162).
  const cache = JSON.stringify({
    "acme/widgets": {
      "1": {
        state: "open",
        ts: "2026-03-19T00:00:00+00:00",
        created_at: "2026-03-01T00:00:00Z",
        signatures: [],
        signature_unverified: 1,
      },
    },
    "acme/other": {
      "99": {
        state: "closed",
        ts: "2026-03-20T12:00:00+00:00",
        signatures: [],
        signature_unverified: 1,
      },
    },
  });
  const gh = ghStub(`
    if (q.includes("issueOrPullRequest")) {
      console.log(JSON.stringify({ data: { repository: {
        r1: { issueState: "CLOSED", createdAt: "2026-03-01T00:00:00Z", body: "" },
      }}}));
    } else if (q.includes("states:OPEN")) {
      console.log(JSON.stringify({ data: { repository: { issues: {
        nodes: [{ number: 1, issueState: "OPEN", createdAt: "2026-03-01T00:00:00Z", body: "" }],
        pageInfo: { hasNextPage: false, endCursor: null },
      }}}}));
    } else if (q.includes("ISSUE_ADVANCED")) {
      ${flowReply("2026-03-01T00:00:00Z")}
    } else process.exit(1);
  `);
  const plans = { "a.md": plan("acme/widgets", [row("a1", "pending", "#1")]) };
  for (const [mode, args, assets] of MODES) {
    assertParity(
      [...args, "--forge-repo", "acme/widgets"],
      { assets, cache, plans, gh },
      `${mode} case 9`,
    );
  }
});

void test("Control #162 case 10: concurrent writer inserts signature_unverified: 1 before lock #1", () => {
  const inserted =
    '{"acme/other":{"99":{"state":"closed","ts":"2026-03-20T12:00:00+00:00","signatures":[],"signature_unverified":1}}}';
  const states = `
    const fs = require("node:fs");
    const path = require("node:path");
    fs.writeFileSync(path.join(process.env.HOME, ".forge-states.json"), ${JSON.stringify(inserted)});
    ${openStates("2026-03-01T00:00:00Z")}
  `;
  for (const [gh, bytes] of [
    [forge(states), 382],
    [forge(states, flowReply("2026-03-01T00:00:00Z")), 427],
  ] as const) {
    for (const [mode, args, assets] of MODES) {
      const res = runPair([...args], { assets, plans: ALPHA, gh });
      const label = `${mode} case 10 (${bytes} bytes)`;
      assert.equal(res.tsRes.status, "handled", label);
      assert.equal(res.tsRes.exitCode, 0, label);
      assert.equal(res.pyRes.status, 0, label);
      assert.equal(res.tsRes.stdout, res.pyRes.stdout, label);
      assert.equal(res.tsRes.stderr, res.pyRes.stderr, label);
      assert.ok(res.tsRes.stdout.includes("quiet: acme/widgets#1"), label);
      assert.equal(res.tsCache, res.pyCache, label);
      assert.equal(Buffer.byteLength(res.tsCache ?? ""), bytes, label);
    }
  }
});

void test("non-ISO timestamps in forge cache are treated as expired in PLAIN and PREFERENCE", () => {
  const gh = forge(openStates("2026-03-01T00:00:00Z"), flowReply("2026-03-01T00:00:00Z"));
  for (const ts of ["not-a-date", 123, "2026-not-a-date"]) {
    const cache = JSON.stringify({
      "acme/widgets": {
        "1": {
          state: "open",
          ts,
          created_at: ts,
        },
      },
    });
    for (const [mode, args, assets] of MODES) {
      assertParity(
        [...args],
        { assets, cache, plans: ALPHA, gh },
        `${mode} non-ISO ts=${JSON.stringify(ts)}`,
      );
    }
  }
});

void test("duplicate normalized forge cache keys match Python resolution and order", () => {
  const gh = forge(openStates("2026-03-01T00:00:00Z"), flowReply("2026-03-01T00:00:00Z"));
  const cache = JSON.stringify({
    "Acme/Widgets": {
      "1": {
        state: "open",
        ts: "2026-03-20T11:55:00+00:00",
        created_at: "2026-03-01T00:00:00Z",
        signatures: [],
      },
    },
    "acme/widgets": {
      "1": {
        state: "closed",
        ts: "2026-03-20T11:58:00+00:00",
        closed_at: "2026-03-18T12:00:00+00:00",
        signatures: [],
      },
    },
  });
  for (const [mode, args, assets] of MODES) {
    assertParity([...args], { assets, cache, plans: ALPHA, gh }, `${mode} duplicate normalized`);
  }
});

void test("F1: ISO timestamps without seconds are preserved during concurrent merge", () => {
  const inserted = '{"acme/widgets":{"1":{"state":"closed","ts":"2026-03-20T12:01Z"}}}';
  const gh = ghStub(`
    const fs = require("node:fs");
    const path = require("node:path");
    const cachePath = path.join(process.env.HOME, ".forge-states.json");
    if (q.includes("issueOrPullRequest")) {
      fs.writeFileSync(cachePath, ${JSON.stringify(inserted)});
      console.log(JSON.stringify({ data: { repository: {
        r1: { issueState: "OPEN", createdAt: "2026-03-01T00:00:00Z", body: "" },
      }}}));
    } else if (q.includes("ISSUE_ADVANCED")) {
      ${flowReply("2026-03-01T00:00:00Z")}
    } else process.exit(1);
  `);
  for (const [mode, args, assets] of MODES) {
    const out = assertParity([...args], { assets, plans: ALPHA, gh }, `${mode} F1`);
    assert.ok(!out.includes("quiet: acme/widgets#1"), `${mode} F1 must not print stale quiet`);
  }
});

void test("F2: concurrent newer closed entry with seconds prevents stale quiet in PREFERENCE", () => {
  const inserted = '{"acme/widgets":{"1":{"state":"closed","ts":"2026-03-20T12:01:00Z"}}}';
  const gh = ghStub(`
    const fs = require("node:fs");
    const path = require("node:path");
    const cachePath = path.join(process.env.HOME, ".forge-states.json");
    if (q.includes("issueOrPullRequest")) {
      fs.writeFileSync(cachePath, ${JSON.stringify(inserted)});
      console.log(JSON.stringify({ data: { repository: {
        r1: { issueState: "OPEN", createdAt: "2026-03-01T00:00:00Z", body: "" },
      }}}));
    } else if (q.includes("ISSUE_ADVANCED")) {
      ${flowReply("2026-03-01T00:00:00Z")}
    } else process.exit(1);
  `);
  for (const [mode, args, assets] of MODES) {
    const out = assertParity([...args], { assets, plans: ALPHA, gh }, `${mode} F2`);
    assert.ok(!out.includes("quiet: acme/widgets#1"), `${mode} F2 must not print stale quiet`);
  }
});

void test("F2 timing: closed entry written during ISSUE_ADVANCED does not suppress quiet in PREFERENCE", () => {
  const inserted = '{"acme/widgets":{"1":{"state":"closed","ts":"2026-03-20T12:01:00Z"}}}';
  const gh = ghStub(`
    const fs = require("node:fs");
    const path = require("node:path");
    const cachePath = path.join(process.env.HOME, ".forge-states.json");
    if (q.includes("issueOrPullRequest")) {
      console.log(JSON.stringify({ data: { repository: {
        r1: { issueState: "OPEN", createdAt: "2026-03-01T00:00:00Z", body: "" },
      }}}));
    } else if (q.includes("ISSUE_ADVANCED")) {
      fs.writeFileSync(cachePath, ${JSON.stringify(inserted)});
      ${flowReply("2026-03-01T00:00:00Z")}
    } else process.exit(1);
  `);
  const res = runPair(["--now", NOW], { assets: PREFERENCE, plans: ALPHA, gh });
  assert.equal(res.tsRes.status, "handled");
  assert.equal(res.tsRes.exitCode, 0);
  assert.equal(res.pyRes.status, 0);
  assert.equal(res.tsRes.stdout, res.pyRes.stdout);
  assert.equal(res.tsRes.stderr, res.pyRes.stderr);
  assert.ok(res.tsRes.stdout.includes("quiet: acme/widgets#1"));
  assert.equal(res.tsCache, res.pyCache);
  assert.equal(Buffer.byteLength(res.tsCache ?? "", "utf8"), 240);
  assert.equal(Buffer.byteLength(res.pyCache ?? "", "utf8"), 240);
});

void test("F3: duplicate normalized key with bogus later timestamp preserves earlier quiet in PLAIN", () => {
  const cache =
    '{"Acme/Widgets":{"1":{"state":"open","ts":"2026-03-20T11:55:00Z","created_at":"2026-03-01T00:00:00Z"}},"acme/widgets":{"1":{"state":"open","ts":"2026-03-20TbogusZ"}}}';
  const gh = ghStub(`
    if (q.includes("ISSUE_ADVANCED")) {
      ${flowReply("2026-03-01T00:00:00Z")}
    } else process.exit(1);
  `);
  for (const [mode, args, assets] of MODES) {
    const out = assertParity([...args], { assets, cache, plans: ALPHA, gh }, `${mode} F3`);
    assert.ok(out.includes("quiet: acme/widgets#1"), `${mode} F3 must keep earlier valid quiet`);
  }
});

void test("F5: nonstandard JSON numbers and depth-260 cache match Python without defer", () => {
  const gh = forge(openStates("2026-03-01T00:00:00Z"), flowReply("2026-03-01T00:00:00Z"));
  const deep = `{"x":${"[".repeat(260)}${"]".repeat(260)}}`;
  for (const [label, cache] of [
    ["NaN", '{"x": NaN}'],
    ["Infinity", '{"x": Infinity}'],
    ["big-int", '{"x": 9007199254740993}'],
    ["depth-260", deep],
  ] as const) {
    for (const [mode, args, assets] of MODES) {
      assertParity([...args], { assets, cache, plans: ALPHA, gh }, `${mode} F5 ${label}`);
    }
  }
});

const ISO_MATRIX = [
  "2026-03-20 12:01+0000",
  "20260320T12:01Z",
  "2026-03-20T1201Z",
  "20260320",
  "2026-03-20",
  "20260320T120102Z",
  "2026-03-20T12:01:02Z",
  "2026-03-20T12:01:00Z",
  "2026-03-20t12:01:00Z",
  "2026-03-20 12:01:00Z",
  "2026-03-20_12:01:00Z",
  "2026-03-20/12:01:00Z",
  "2026-03-20x12:01:00Z",
  "2026-03-20T12:01:00z",
  "2026-03-20T12:01:00+0000",
  "2026-03-20T12:01:00+00:00",
  "2026-03-20T12:01:00-0500",
  "2026-03-20T12:01:00+02:30",
  "2026-03-20T12:01:00+00:00:30",
  "2026-03-20T12:01:00+000030",
  "2026-03-20T12:01:00",
  "2026-03-20T12:01:00+00",
  "2026-03-20T12:01:00-05",
  "2026-03-20T12Z",
  "2026-03-20T12+00:00",
  "2026-03-20T12:01Z",
  "2026-03-20T11:55Z",
  "2026-03-01T00:00Z",
  "2026-03-20T12:01:00.1Z",
  "2026-03-20T12:01:00.123456Z",
  "2026-03-20T12:01:00.1234567Z",
  "2026-03-20T12:01:00,123456Z",
  "2026-03-20T12:01:00.Z",
  "2026-W12-5",
  "2026W125",
  "2026-W12-5T12:01Z",
  "2026-W53-1",
  "2026-W53-1T00:00Z",
  "2026-W12",
  "2026-W12T12:01Z",
  "2026W125T1201Z",
  "2026-03-20T24:00Z",
  "2026-03-20T24:00:00Z",
  "2026-03-20T24:00:01Z",
  "2026-02-29",
  "2026-02-29T00:00:00Z",
  "2026-02-30",
  "2026-02-30T12:00:00Z",
  "2026-04-31T12:00:00Z",
  "2026-13-01T12:00:00Z",
  "2026-03-20TbogusZ",
  "2026-03-20Z",
  "2026-03-20T12:01:00Z+00:00",
  "2026-03-20T12:01:00 +00:00",
  "2026-03-20T12:01:00+00:00:00.5",
  "2026-03-20T12:01:00+01:00:00.5",
  "2026-03-20T12:01:00+24:00",
  "2026-03-20T12:01:00+00:60",
  "2026-04-31",
  "2026-13-01",
];

const SCRIPTS = fileURLToPath(
  new URL("../../../../skills/agent-orchestration/scripts/", import.meta.url),
);
const PY_ISO_PROBE = `
import datetime, json, sys
sys.path.insert(0, sys.argv[1])
import orch_ledger_fields as f
epoch = datetime.datetime(1970, 1, 1, tzinfo=datetime.timezone.utc)
out = []
for raw in json.loads(sys.stdin.read()):
    at = f._ts({"ts": raw}, require_offset=True)
    if at is None:
        out.append(None)
    else:
        d = at - epoch
        out.append(str((d.days * 86400 + d.seconds) * 1_000_000 + d.microseconds))
print(json.dumps([sys.version_info.minor, out]))
`;

void test("F1 ISO matrix: isoMicros matches Python _ts(require_offset=True) across all forms", () => {
  const py = spawnSync("python3", ["-I", "-c", PY_ISO_PROBE, SCRIPTS], {
    input: JSON.stringify(ISO_MATRIX),
    encoding: "utf8",
  });
  assert.equal(py.status, 0, py.stderr);
  const [minor, expected] = JSON.parse(py.stdout) as [number, (string | null)[]];
  assert.equal(expected.length, ISO_MATRIX.length);
  for (let i = 0; i < ISO_MATRIX.length; i++) {
    const raw = ISO_MATRIX[i] ?? "";
    const actual = isoMicros(raw);
    const actualText = actual === null ? null : String(actual);
    // Freeze the Python 3.14 result only where earlier interpreters disagree.
    if (minor < 14 && (raw.endsWith("T24:00Z") || raw.endsWith("T24:00:00Z"))) {
      assert.equal(expected[i], null, raw);
      assert.equal(actualText, "1774051200000000", raw);
      continue;
    }
    if (minor === 13 && (raw.endsWith(".Z") || raw.endsWith("+00:00:00.5"))) {
      assert.equal(actualText, "1774008060000000", raw);
      continue;
    }
    assert.equal(actualText, expected[i], `isoMicros(${JSON.stringify(raw)})`);
  }
});

void test("F1 board parity: missed ISO spellings, week dates, offsets, separators, and invalid dates", () => {
  const cases = [
    ["2026-03-20 12:01+0000", false],
    ["20260320T12:01Z", false],
    ["2026-03-20T1201Z", false],
    ["2026-W12-5T12:01Z", false],
    ["2026-03-20_12:01:00Z", false],
    ["2026-03-20T12:01:00+00:00:30", false],
    ["2026-03-20T12:01:00,123456Z", false],
    ["2026-02-29T12:01:00Z", true],
  ] as const;
  for (const [ts, expectQuiet] of cases) {
    const inserted = JSON.stringify({
      "acme/widgets": { "1": { state: "closed", ts } },
    });
    const gh = ghStub(`
      const fs = require("node:fs");
      const path = require("node:path");
      const cachePath = path.join(process.env.HOME, ".forge-states.json");
      if (q.includes("issueOrPullRequest")) {
        fs.writeFileSync(cachePath, ${JSON.stringify(inserted)});
        console.log(JSON.stringify({ data: { repository: {
          r1: { issueState: "OPEN", createdAt: "2026-03-01T00:00:00Z", body: "" },
        }}}));
      } else if (q.includes("ISSUE_ADVANCED")) {
        ${flowReply("2026-03-01T00:00:00Z")}
      } else process.exit(1);
    `);
    for (const [mode, args, assets] of MODES) {
      const out = assertParity([...args], { assets, plans: ALPHA, gh }, `${mode} ts=${ts}`);
      assert.equal(out.includes("quiet: acme/widgets#1"), expectQuiet, `${mode} ts=${ts}`);
    }
  }
});
