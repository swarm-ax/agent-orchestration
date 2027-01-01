import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";

import {
  fixture,
  pythonSelect,
  taken,
  type Answer,
  type Box,
} from "../../tooling/parity/select-journal-fixture.ts";
import { pythonRegex } from "../parity/regex.ts";
import { runSelect } from "./entry.ts";

const OPUS = "claude:claude-opus-5-5";
const SONNET = "claude:claude-sonnet-5-5";
const SOL = "codex:gpt-6-2-sol";
const HOUR = 3_600_000;
const STAMP = pythonRegex(
  String.raw`[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:]{8}(?:\.[0-9]+)?(?:Z|[+-][0-9]{2}:[0-9]{2})`,
  "g",
);
const SELECTION = pythonRegex(String.raw`(?<=--selection )[0-9a-f]{32}\b`, "g");

const FOLLOWUPS = pythonRegex(String.raw`(?<="followups":\[)"[0-9a-f]{64}"`);

const iso = (hours: number): string =>
  new Date(Date.now() + hours * HOUR).toISOString().slice(0, 19) + "+00:00";

/** Everything a call leaves behind: its answer, its ledger rows, the assets and the gate index. */
type Left = Answer & { assets: string; gates: string | undefined };
type Case = {
  providers: string[];
  args: string[];
  /** More top-level assets lines. */
  extra?: string[];
  preferences?: string[];
  /** Cadence resets move with the clock: they compare in ten-minute steps, without the digest of
   * the follow-up that holds one. */
  moving?: true;
};

function normal(text: string, start: number, moving: boolean): string {
  return text.replace(SELECTION, "<sel>").replace(STAMP, (stamp) => {
    const off = Date.parse(stamp) - start;
    if (Math.abs(off) < 300_000) return "<now>";
    return moving ? `<now+${Math.floor((off + 300_000) / 600_000)}>` : stamp;
  });
}

function yaml(one: Case): string {
  return [
    "version: 1",
    "preferences:",
    "  pay_per_use: never",
    ...(one.preferences ?? []).map((line) => `  ${line}`),
    "providers:",
    ...one.providers.map((line) => `  ${line}`),
    ...(one.extra ?? []),
    "",
  ].join("\n");
}

const gateIndex = (b: Box): string => `${b.ledger}.gates.json`;

function left(b: Box, start: number, one: Case, answer: Omit<Answer, "rows">): Left {
  const n = (text: string) => normal(text, start, one.moving === true);
  const got = taken(b, "", answer);
  const index = existsSync(gateIndex(b)) ? n(readFileSync(gateIndex(b), "utf8")) : undefined;
  const gates = one.moving ? index?.replace(FOLLOWUPS, "<digests>") : index;
  rmSync(gateIndex(b), { force: true });
  return {
    exit: got.exit,
    stdout: n(got.stdout),
    stderr: n(got.stderr),
    rows: JSON.parse(n(JSON.stringify(got.rows))) as unknown[],
    assets: n(readFileSync(b.env.assetsPath, "utf8")),
    gates,
  };
}

/** Both sides answer `one` from the same files and leave the same behind. */
function same(label: string, one: Case, check: (left: Left) => void): void {
  fixture((b) => {
    const start = Date.now();
    const text = yaml(one);
    writeFileSync(b.env.assetsPath, text);
    const py = pythonSelect(b, one.args);
    const python = left(b, start, one, { exit: py.status, stdout: py.stdout, stderr: py.stderr });
    writeFileSync(b.env.assetsPath, text);
    const ts = runSelect(one.args, b.env);
    assert.equal(ts.kind, "handled", `${label}: ${JSON.stringify(ts)}\nPY: ${py.stdout}`);
    const native = left(b, start, one, { exit: ts.exitCode, stdout: ts.stdout, stderr: ts.stderr });
    assert.deepEqual(native, python, label);
    check(native);
  });
}

/** The engine leaves `one` to Python, and touches nothing first. */
function defers(label: string, one: Case, reason: string): void {
  fixture((b) => {
    const text = yaml(one);
    writeFileSync(b.env.assetsPath, text);
    const home = dirname(b.ledger);
    const files = readdirSync(home).sort();
    const ts = runSelect(one.args, b.env);
    assert.equal(ts.kind, "defer", `${label}: ${JSON.stringify(ts)}`);
    assert.equal(ts.reason, reason, label);
    assert.equal(readFileSync(b.env.assetsPath, "utf8"), text, label);
    assert.equal(readFileSync(b.ledger, "utf8"), "", label);
    const lock = (name: string) => !name.endsWith(".lock") && name !== "cache";
    assert.deepEqual(readdirSync(home).sort().filter(lock), files.filter(lock), label);
    assert.ok(!existsSync(join(home, "ledger.jsonl.gates.json")), label);
  });
}

const call = (role: string, offers: string, level = "hard/medium"): string[] => {
  const [complexity = "", risk = ""] = level.split("/");
  const flags = ["--role", role, "--complexity", complexity, "--risk", risk, "--available", offers];
  return role === "reviewer" ? [...flags, "--implementer", "claude-opus-5-5"] : flags;
};
const item = (args: string[], run = "run-1"): string[] => [
  ...args,
  "--ref",
  "item-1",
  ...(run === "" ? [] : ["--run-id", run]),
];
const spent = (id: string, ...more: string[]): string[] => [
  `- id: ${id}`,
  "  status: exhausted",
  ...more.map((line) => `  ${line}`),
];
const held = (needs: string) => (got: Left) => {
  assert.equal(got.exit, 4, got.stdout);
  assert.ok(!got.stdout.includes("--selection"), got.stdout);
  assert.deepEqual(
    got.rows.map((row) => (row as { event?: string }).event),
    ["gate"],
  );
  assert.ok(got.assets.includes(needs), got.assets);
};
const silent = (text: string) => (got: Left) => {
  assert.equal(got.exit, 4, got.stdout);
  assert.ok(got.stdout.includes(text), got.stdout);
  assert.deepEqual([got.rows, got.gates], [[], undefined]);
  assert.ok(!got.assets.includes("followups"), got.assets);
};

const both = [
  ...spent("claude", `resets_at: ${iso(3)}`),
  ...spent("codex", `resets_at: ${iso(50)}`),
];

void test("an implementer waits for the first exhausted offer that meets the tier", () => {
  const args = call("implementer", `${OPUS},${SOL}`);
  same("tracked", { providers: both, args: item(args) }, held("item-1"));
  same("no run", { providers: both, args: item(args, "") }, held("item-1"));
  same("untracked", { providers: both, args }, silent("no follow-up was recorded (no --ref)"));
});

void test("a reviewer waits for the first exhausted offer of its tier, then of any", () => {
  for (const level of ["hard/medium", "hard/high", "standard/low"]) {
    const args = call("reviewer", `${OPUS},${SOL}`, level);
    same(`${level} tracked`, { providers: both, args: item(args) }, held("item-1"));
    same(`${level} no run`, { providers: both, args: item(args, "") }, held("item-1"));
    same(`${level} untracked`, { providers: both, args }, silent("hold the review until"));
  }
});

void test("windows, groups and individual locks set the reset and what the follow-up needs", () => {
  const window = (name: string, status: string, at: string) => [
    `  - window: ${name}`,
    `    status: ${status}`,
    `    resets_at: ${at}`,
  ];
  const shapes: Record<string, string[]> = {
    "two windows": spent(
      "claude",
      "windows:",
      ...window("5h", "exhausted", iso(2)),
      ...window("7d", "exhausted", iso(40)),
    ),
    "exhausted until": spent("claude", `exhausted_until: ${iso(7)}`, `resets_at: ${iso(3)}`),
    "zulu reset": spent("claude", `resets_at: ${iso(3).replace("+00:00", "Z")}`),
    "unknown reset": spent("claude"),
    group: [
      "- id: claude",
      "  status: ok",
      "  groups:",
      "    - name: big",
      "      models: [claude-opus-5-5]",
      "      status: exhausted",
      `      resets_at: ${iso(9)}`,
    ],
    lock: [
      "- id: claude",
      "  status: ok",
      "  groups:",
      "    - name: own",
      "      models: [claude-opus-5-5]",
      `      exhausted_models: {claude-opus-5-5: "${iso(5)}"}`,
    ],
  };
  for (const [name, providers] of Object.entries(shapes))
    for (const role of ["implementer", "reviewer"]) {
      const args = call(role, OPUS);
      same(`${name} ${role}`, { providers, args: item(args) }, (got) => assert.equal(got.exit, 4));
      same(`${name} ${role} untracked`, { providers, args }, (got) => assert.equal(got.exit, 4));
    }
  same(
    "cadence",
    {
      providers: spent("claude", "resets: 5h"),
      args: item(call("implementer", OPUS)),
      moving: true,
    },
    held("<now+"),
  );
});

void test("a resume follow-up of the item is updated or kept in place", () => {
  const args = item(call("implementer", OPUS));
  const reset = iso(3);
  const providers = spent("claude", `resets_at: ${reset}`);
  const due = new Date(Date.parse(reset) + 120_000).toISOString().slice(0, 19) + "+00:00";
  for (const [after, needs, recovery, word] of [
    [due, "T3", true, "followup already scheduled"],
    [due, "T3", false, "followup updated"],
    [due, "T4", true, "followup updated"],
    [iso(30), "T3", true, "followup updated"],
  ] as const) {
    const extra = [
      "followups:",
      "  - ref: item-1",
      "    kind: resume",
      `    needs: ${needs}`,
      `    after: "${after}"`,
      `    on_recovery: ${recovery}`,
    ];
    same(`${needs} ${after} ${recovery}`, { providers, args, extra }, (got) => {
      assert.equal(got.exit, 4);
      assert.ok(got.stdout.includes(word), got.stdout);
      assert.ok(got.stdout.includes("; follow-up in place: schedule its wakeup"), got.stdout);
    });
  }
});

void test("a high-risk review waits for its tier while a lower offer is usable", () => {
  const providers = [
    "- id: claude",
    "  status: ok",
    "  groups:",
    "    - name: big",
    "      models: [claude-opus-5-5]",
    "      status: exhausted",
    `      resets_at: ${iso(3)}`,
  ];
  const args = call("reviewer", `${SONNET},${OPUS}`, "hard/high");
  const quiet = (got: Left) => assert.ok(!got.stdout.includes("note:"), got.stdout);
  same(
    "tracked",
    { providers, args: item(args) },
    (got) => (held("needs: provider:claude/big/T4")(got), quiet(got)),
  );
  same("untracked", { providers, args }, (got) => (silent("hold the review")(got), quiet(got)));
  const preferences = ["below_tier: stage"];
  defers("a below_tier choice", { providers, args, preferences }, "no reviewer meets the tier");
});

void test("a reviewer of the author's family still answers at stages 2 and 3", () => {
  const providers = ["- id: claude", "  status: ok", ...spent("codex", `resets_at: ${iso(3)}`)];
  for (const offers of [`${OPUS},${SOL}`, `${SONNET},${SOL}`]) {
    const args = call("reviewer", offers, "standard/low");
    same(`untracked ${offers}`, { providers, args }, (got) => assert.equal(got.exit, 0));
  }
});

for (const [stage, offer, why] of [
  [2, SONNET, "no different-family candidate meets T2"],
  [3, OPUS, "no other model meets T2"],
] as const)
  void test(`an excluded cross-family offer still explains a stage ${stage} reviewer`, () => {
    const providers = ["- id: claude", "  status: ok", "- id: codex", "  status: ok"];
    const args = call("reviewer", `${offer},${SOL}`, "standard/low");
    same(offer, { providers, args: [...args, "--exclude-provider", "codex"] }, (got) => {
      assert.equal(got.exit, 0);
      assert.ok(got.stdout.includes(why), got.stdout);
    });
  });

void test("an untracked hold in another time zone stays with Python", () => {
  fixture((b) => {
    writeFileSync(b.env.assetsPath, yaml({ providers: both, args: [] }));
    b.env.env = { ...b.env.env, TZ: process.env.TZ === "Etc/GMT+7" ? "UTC" : "Etc/GMT+7" };
    assert.deepEqual(runSelect(call("implementer", OPUS), b.env), {
      kind: "defer",
      reason: "the time zone needs Python",
    });
  });
});

void test("what is not modelled stays with Python, and nothing is written", () => {
  const later = `resets_at: ${iso(3)}`;
  const sonnet = ["- id: claude", "  status: ok", ...spent("codex", later)];
  const lowest = call("implementer", `${SONNET},${SOL}`, "hard/high");
  defers(
    "an item nobody can take, which records a gate",
    { providers: sonnet, args: item(lowest) },
    "no offer meets the tier",
  );
  same("untracked", { providers: sonnet, args: lowest }, (got) => {
    assert.equal(got.exit, 2, got.stdout);
    assert.deepEqual([got.rows, got.gates], [[], undefined]);
  });
  defers(
    "nothing to wait for",
    { providers: sonnet, args: item(call("implementer", SONNET, "hard/high")) },
    "no offer meets the tier",
  );
  defers(
    "a lock outside UTC",
    {
      providers: [
        "- id: claude",
        "  status: ok",
        "  groups:",
        "    - name: own",
        "      models: [claude-opus-5-5]",
        `      exhausted_models: {claude-opus-5-5: "${iso(5).replace("+00:00", "+02:00")}"}`,
      ],
      args: item(call("implementer", OPUS)),
    },
    "an individual lock outside UTC",
  );
});
