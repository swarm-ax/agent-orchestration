// Differential of `ledgerLines` against what `orch.py select --role reviewer` prints from
// follow-ups and a tracked select refusal through the command wire.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";

import { parseYaml, type YamlMap } from "../core/yaml.ts";
import { pythonRegex } from "../parity/regex.ts";
import { ledgerLines } from "./ledger-lines.ts";
import { guarded, handled } from "./types.ts";

const base = mkdtempSync(join(tmpdir(), "ledger-lines-"));
after(() => rmSync(base, { recursive: true, force: true }));

const NOW = "2026-12-10T12:00:00+00:00";
const ARGS = ["--available", "codex:gpt-6-2-sol,claude:claude-opus-5-5"];
const REVIEWER = ["--role", "reviewer", "--implementer", "claude-opus-5-5"];

// One interpreter for every case: `main` reads the assets each time.
const ORACLE = `import contextlib,io,json,os,sys
sys.path.insert(0,sys.argv[1])
import orch
out=[]
for case in json.load(sys.stdin):
    os.chdir(case["home"])
    text=io.StringIO()
    with contextlib.redirect_stdout(text):
        try:
            orch.main(["select",*case["args"],"--assets","assets.yaml","--now",case["now"],"--complexity","standard","--risk","low"])
        except SystemExit:
            pass
    out.append(text.getvalue().splitlines())
print(json.dumps(out))`;

/** The lines Python takes from follow-ups and from what waits after them. */
const FOLLOWUP = pythonRegex(
  String.raw`^(followup due:|note: \d+ stale follow-up|note: .* is pending; run probe|advisory: reminder)`,
);

type Case = { assets: string; args: string[] };

function oracle(cases: readonly Case[]): string[][] {
  const input = cases.map(({ assets, args }, i) => {
    const home = join(base, String(i));
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, "assets.yaml"), assets);
    return { home, args, now: NOW };
  });
  const run = spawnSync(
    "python3",
    ["-c", ORACLE, join(import.meta.dirname, "../../../skills/agent-orchestration/scripts")],
    {
      input: JSON.stringify(input),
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      timeout: 120_000,
      env: { HOME: base, PATH: process.env["PATH"] ?? "", PYTHONDONTWRITEBYTECODE: "1" },
    },
  );
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout) as string[][];
}

function engine(assets: string): { deferred: string } | { lines: string[] } {
  let lines: string[] = [];
  const result = guarded(() => {
    lines = ledgerLines({
      assets: parseYaml(assets) as YamlMap,
      now: { ms: Date.parse(NOW), offsetMinutes: 0 },
    });
    return handled(0, []);
  });
  return result.kind === "defer" ? { deferred: result.reason } : { lines };
}

const HEAD = [
  "version: 1",
  "providers:",
  "  - id: claude",
  "    status: ok",
  "  - id: codex",
  "    status: ok",
];
const DATES = [
  "2026-12-10T11:00:00+00:00",
  "2026-12-09",
  "2026-12-07T12:00:00+00:00",
  "2026-12-07T11:59:59+00:00",
  "2026-12-03T12:00:00+00:00",
  "2026-12-03T11:59:59+00:00",
  "2026-12-11T00:00:00+00:00",
  "2026-10-01T00:00:00+00:00",
];
const APPROVALS = [
  [],
  ["  approved_emergency:", '    - "gpt-6-2-sol@max"'],
  [
    "  approved_emergency:",
    '    - { target: "gpt-6-2-sol@max", until: "2026-12-20T00:00:00+00:00" }',
  ],
  ["  approved_fast: []", "  approved_emergency: []"],
];

function generated(seed: number): string {
  let state = seed * 2654435761 + 11;
  const next = (n: number): number => {
    state = (state * 48271) % 2147483647;
    return state % n;
  };
  const followups = Array.from({ length: next(6) }, (_, i) => {
    const kind = ["review", "resume", "preferred-review"][next(3)] ?? "review";
    const keys = ["recorded_at", "after", "seen_at"].filter(() => next(3) === 0);
    const dated = (keys.length === 0 ? ["recorded_at"] : keys).map(
      (key) => `    ${key}: "${DATES[next(DATES.length)] ?? NOW}"`,
    );
    return [`  - kind: ${kind}`, `    ref: item-${String(i)}`, "    needs: any", ...dated];
  }).flat();
  const days = [undefined, 0, 3, 7, 30][next(5)];
  const preferences = [
    ...(days === undefined ? [] : ["  followups:", `    expire_after_days: ${String(days)}`]),
    ...(APPROVALS[next(APPROVALS.length)] ?? []),
  ];
  return [
    ...HEAD,
    ...(preferences.length === 0 ? [] : ["preferences:", ...preferences]),
    ...(followups.length === 0 ? [] : ["followups:", ...followups]),
    "",
  ].join("\n");
}

void test("the reviewer's follow-up lines equal Python's", () => {
  const assets = Array.from({ length: 60 }, (_, seed) => generated(seed));
  const due = [...HEAD, "followups:", "  - ref: item-1", "    needs: any", ""]
    .join("\n")
    .replace("needs: any", `needs: any\n    recorded_at: "${NOW}"`);
  const [implementer = [], ...got] = oracle([
    { assets: due, args: ARGS },
    { assets: due, args: [...ARGS, ...REVIEWER] },
    ...assets.map((text) => ({ assets: text, args: [...ARGS, ...REVIEWER] })),
  ]);
  // The same follow-up is due for an implementer, which the reviewer path never says.
  assert.ok(implementer.some((line) => line.startsWith("followup due:")));
  let stale = 0;
  for (const [i, text] of [due, ...assets].entries()) {
    const lines = got[i] ?? [];
    assert.ok(
      lines.some((line) => line.startsWith("action: dispatch reviewer")),
      lines.join("\n"),
    );
    const want = lines.filter((line) => FOLLOWUP.test(line));
    assert.deepEqual(engine(text), { lines: want }, text);
    stale += want.length;
  }
  assert.ok(stale > 10, `only ${String(stale)} cases had a stale note`);
});

const approval = (entry: string): string =>
  [...HEAD, "preferences:", "  approved_emergency:", `    - ${entry}`, ""].join("\n");

void test("pending resets defer and iterable legacy follow-ups are ignored", () => {
  for (const until of ["next-reset", "reset", "reset:weekly"]) {
    const text = approval(`{ target: "gpt-6-2-sol@max", until: "${until}" }`);
    assert.deepEqual(engine(text), { deferred: "ledger lines: a pending approval" }, until);
  }
  const fast = [
    ...HEAD,
    "preferences:",
    "  approved_fast:",
    "    - { target: codex, until: next-reset }",
    "",
  ];
  assert.deepEqual(engine(fast.join("\n")), { deferred: "ledger lines: a pending approval" });
  // A bound approval waits for nothing more.
  const bound = approval('{ target: "gpt-6-2-sol@max", until: next-reset, bound: [] }');
  assert.deepEqual(engine(bound), { lines: [] });
  const mapped = [...HEAD, "followups:", "  a: 1", ""].join("\n");
  const legacy = [
    [mapped, []],
    [[...HEAD, "followups: broken", ""].join("\n"), []],
    [
      [...HEAD, "followups:", "  - recorded_at: 20261201", ""].join("\n"),
      ["note: 1 stale follow-up(s); run orch.py followups --stale"],
    ],
  ] as const;
  const replies = oracle(legacy.map(([assets]) => ({ assets, args: [...ARGS, ...REVIEWER] })));
  for (const [index, [assets, lines]] of legacy.entries()) {
    const reply = replies[index] ?? [];
    assert.ok(
      reply.some((line) => line.startsWith("action: dispatch reviewer")),
      reply.join("\n"),
    );
    assert.deepEqual(
      reply.filter((line) => FOLLOWUP.test(line)),
      lines,
    );
    assert.deepEqual(engine(assets), { lines });
  }
});
