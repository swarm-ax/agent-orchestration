// Differential parity of `--available @file` in select, defer, and escalate against orch.py.
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { offeredPairs } from "./inputs.ts";
import { assets, compare, plain, pool, type Case } from "./select-sandbox.process.test.ts";
import { guarded, handled, type RoutingEnv } from "./types.ts";

const capsJson = JSON.stringify({
  providers: [
    {
      providerInstanceId: "claude",
      canRunChildTask: true,
      models: [{ id: "claude-opus-5-5" }, { id: "claude-sonnet-5-5" }],
    },
    {
      providerInstanceId: "codex",
      canRunChildTask: true,
      models: [{ id: "gpt-6-2-sol" }],
    },
    {
      providerInstanceId: "disabled_pool",
      canRunChildTask: false,
      models: [{ id: "gpt-6-2-sol" }],
    },
  ],
});

const emptyCapsJson = JSON.stringify({
  providers: [{ providerInstanceId: "claude", canRunChildTask: false, models: [{ id: "m" }] }],
});

const pairsText = [
  "# discovered pairs",
  "claude:claude-opus-5-5, claude:claude-sonnet-5-5 # active",
  "codex:gpt-6-2-sol",
  "",
].join("\n");

const ranked: Case[] = [
  {
    name: "invalid UTF-8 matches the unreadable file refusal",
    args: ["--available", "@invalid.json", "--complexity", "standard", "--risk", "low"],
    assets: null,
    files: { "invalid.json": Buffer.from([0xff]) as unknown as string },
    python: "is not readable",
  },

  {
    name: "UTF-8 capability labels and descriptions match Python",
    args: ["--available", "@unicode.json", "--complexity", "standard", "--risk", "low"],
    assets: plain,
    files: {
      "unicode.json": JSON.stringify({
        displayName: "Équipe · 中文 — 🚀 … 𐐷",
        notes: "Accented résumé",
        providers: [
          {
            providerInstanceId: "claude",
            canRunChildTask: true,
            label: "模型 · Claude",
            models: [{ id: "claude-opus-5-5", displayName: "Opus — 🚀", description: "… café" }],
          },
        ],
      }),
    },
  },
  {
    name: "select @caps.json capabilities discovery",
    args: ["--available", "@caps.json", "--complexity", "standard", "--risk", "low"],
    assets: plain,
    files: { "caps.json": capsJson },
  },
  {
    name: "select @pairs.txt plain pairs with comments",
    args: ["--available", "@pairs.txt", "--complexity", "standard", "--risk", "low"],
    assets: plain,
    files: { "pairs.txt": pairsText },
  },
  {
    name: "select @missing.json unreadable file",
    args: ["--available", "@missing.json", "--complexity", "standard", "--risk", "low"],
    assets: null,
  },
  {
    name: "select bare @ path",
    args: ["--available", "@", "--complexity", "standard", "--risk", "low"],
    assets: null,
  },
  {
    name: "select @broken.json invalid JSON",
    args: ["--available", "@broken.json", "--complexity", "standard", "--risk", "low"],
    assets: null,
    files: { "broken.json": "{invalid" },
  },
  {
    name: "select @empty-caps.json no child-capable provider",
    args: ["--available", "@empty-caps.json", "--complexity", "standard", "--risk", "low"],
    assets: null,
    files: { "empty-caps.json": emptyCapsJson },
  },
  {
    name: "defer @pairs.txt missing tier refusal",
    command: "defer",
    args: ["--ref", "X", "--available", "@pairs.txt"],
    assets: null,
    files: { "pairs.txt": pairsText },
  },
  {
    name: "escalate @caps.json bad current refusal",
    command: "escalate",
    args: [
      "--role",
      "implementer",
      "--ref",
      "X",
      "--current",
      "not-a-rung",
      "--cause",
      "rework",
      "--available",
      "@caps.json",
    ],
    assets: null,
    files: { "caps.json": capsJson },
  },
  {
    name: "select @caps.json with two same-family pools",
    args: ["--available", "@caps.json", "--complexity", "hard", "--risk", "low"],
    assets: assets(pool("claude"), pool("codex")),
    files: { "caps.json": capsJson },
  },
  {
    name: "F1: truthy string disabled excludes provider",
    args: ["--available", "@disabled-str.json", "--complexity", "standard", "--risk", "low"],
    assets: plain,
    files: {
      "disabled-str.json": JSON.stringify({
        providers: [
          {
            providerInstanceId: "claude",
            canRunChildTask: true,
            disabled: "maintenance",
            models: [{ id: "claude-opus-5-5" }],
          },
          {
            providerInstanceId: "codex",
            canRunChildTask: true,
            models: [{ id: "gpt-6-2-sol" }],
          },
        ],
      }),
    },
  },
  {
    name: "F1: can_run_child without canRunChildTask is rejected like orch.py",
    args: ["--available", "@snake-only.json", "--complexity", "standard", "--risk", "low"],
    assets: null,
    files: {
      "snake-only.json": JSON.stringify({
        providers: [{ id: "claude", can_run_child: true, models: ["claude-opus-5-5"] }],
      }),
    },
  },
];

const deferred: Case[] = [
  {
    name: "non-ASCII pairs comment defers",
    args: ["--available", "@pairs.txt", "--complexity", "standard", "--risk", "low"],
    assets: null,
    files: { "pairs.txt": "claude:opus # café\n" },
    reason: "discovery file holds non-ASCII text",
  },
  {
    name: "non-ASCII provider ID defers before trimming",
    args: ["--available", "@ids.json", "--complexity", "standard", "--risk", "low"],
    assets: null,
    files: {
      "ids.json":
        '{"providers":[{"providerInstanceId":"claude ","canRunChildTask":true,"models":["m"]}],"label":"é"}',
    },
    reason: "discovery file holds non-ASCII text",
  },
  {
    name: "non-ASCII model ID in capabilities defers",
    args: ["--available", "@ids.json", "--complexity", "standard", "--risk", "low"],
    assets: null,
    files: {
      "ids.json": '{"providers":[{"id":"claude","canRunChildTask":true,"models":["modèle"]}]}',
    },
    reason: "discovery file holds non-ASCII text",
  },
  {
    name: "non-ASCII JSON error defers before output",
    args: ["--available", "@broken.json", "--complexity", "standard", "--risk", "low"],
    assets: null,
    files: { "broken.json": '{"label":"é",' },
    reason: "discovery file holds non-ASCII text",
    python: "not valid JSON",
  },
  {
    name: "escaped surrogate in JSON defers",
    args: ["--available", "@surrogate.json", "--complexity", "standard", "--risk", "low"],
    assets: null,
    files: { "surrogate.json": '{"providers":[],"label":"\\ud800"}' },
    reason: "discovery file contains escaped surrogates",
    python: "capabilities JSON lists no provider",
  },
  {
    name: "select @file with non-ASCII content defers",
    args: ["--available", "@nonascii.txt", "--complexity", "standard", "--risk", "low"],
    assets: null,
    files: { "nonascii.txt": "claude:mod\u00e9l\n" },
    reason: "discovery file holds non-ASCII text",
    python: "claude:modél",
  },
  {
    name: "select unreadable @file beside plans dir defers",
    args: ["--available", "@missing.json", "--complexity", "standard", "--risk", "low"],
    assets: null,
    home: { "plans/x.md": "# x\n" },
    reason: "pause state may precede --available @file error",
  },
  {
    name: "F2: capabilities JSON with CODEX_THREAD_ID defers",
    args: ["--available", "@caps.json", "--complexity", "standard", "--risk", "low"],
    assets: plain,
    files: { "caps.json": capsJson },
    env: { CODEX_THREAD_ID: "codex-1" },
    reason: "capabilities JSON implies harness t3 over CODEX_THREAD_ID",
  },
  {
    name: "F3: comma in decoded model string defers",
    args: ["--available", "@comma.json", "--complexity", "standard", "--risk", "low"],
    assets: null,
    files: {
      "comma.json": JSON.stringify({
        providers: [{ providerInstanceId: "claude", canRunChildTask: true, models: ["a,b"] }],
      }),
    },
    reason: "discovery pair contains control characters or comma",
  },
  {
    name: "F3: control character in decoded model string defers",
    args: ["--available", "@ctrl.json", "--complexity", "standard", "--risk", "low"],
    assets: null,
    files: {
      "ctrl.json": JSON.stringify({
        providers: [{ providerInstanceId: "claude", canRunChildTask: true, models: ["a\u0001b"] }],
      }),
    },
    reason: "discovery pair contains control characters or comma",
  },
  {
    name: "F4: empty providerInstanceId falling back to id defers",
    args: ["--available", "@empty-pid.json", "--complexity", "standard", "--risk", "low"],
    assets: null,
    files: {
      "empty-pid.json": JSON.stringify({
        providers: [{ providerInstanceId: "", id: "claude", canRunChildTask: true, models: ["m"] }],
      }),
    },
    reason: "capabilities JSON has odd provider shape",
  },
  {
    name: "F5: non-list models defers",
    args: ["--available", "@str-models.json", "--complexity", "standard", "--risk", "low"],
    assets: null,
    files: {
      "str-models.json": JSON.stringify({
        providers: [{ providerInstanceId: "claude", canRunChildTask: true, models: "abc" }],
      }),
    },
    reason: "capabilities JSON has odd provider shape",
  },
  {
    name: "F6: UTF-8 BOM defers",
    args: ["--available", "@bom.json", "--complexity", "standard", "--risk", "low"],
    assets: null,
    files: { "bom.json": "\ufeff" + capsJson },
    reason: "discovery file has UTF-8 BOM",
    python: "not provider:model",
  },
  {
    name: "F6: Python NaN in JSON defers",
    args: ["--available", "@nan.json", "--complexity", "standard", "--risk", "low"],
    assets: null,
    files: { "nan.json": '{"providers": [], "x": NaN}' },
    reason: "discovery JSON may use Python NaN/Infinity",
  },
  {
    name: "F7: trailing slash in @file path defers",
    args: ["--available", "@caps.json/", "--complexity", "standard", "--risk", "low"],
    assets: null,
    files: { "caps.json": capsJson },
    reason: "discovery file path form",
  },
  {
    name: "F7: parent-dir segment in @file path defers",
    args: ["--available", "@sub/../caps.json", "--complexity", "standard", "--risk", "low"],
    assets: null,
    files: { "caps.json": capsJson },
    reason: "discovery file path form",
  },
  {
    name: "trailing /. segment in @file path defers",
    args: ["--available", "@caps.json/.", "--complexity", "standard", "--risk", "low"],
    assets: null,
    files: { "caps.json": capsJson },
    reason: "discovery file path form",
  },
  {
    name: "U+FEFF inside decoded model string defers",
    args: ["--available", "@feff.json", "--complexity", "standard", "--risk", "low"],
    assets: null,
    files: {
      "feff.json": '{"providers":[{"id":"claude","canRunChildTask":true,"models":["\\ufeff"]}]}',
    },
    reason: "capabilities JSON has odd provider shape",
  },
  {
    name: ">4300-digit integer in JSON defers",
    args: ["--available", "@bigint.json", "--complexity", "standard", "--risk", "low"],
    assets: null,
    files: {
      "bigint.json": `{"providers":[{"id":"claude","canRunChildTask":true,"models":["m"]}],"n":${"9".repeat(4301)}}`,
    },
    reason: "discovery JSON has >4300-digit integer",
  },
];

await compare(ranked, deferred);

void test("discovery files shorter than a UTF-8 BOM still parse or refuse normally", () => {
  const env: RoutingEnv = { cwd: "/", assetsPath: "/assets.yaml", repoRoot: "/", env: {} };
  for (const text of ["", " ", "# "])
    assert.deepEqual(
      offeredPairs("@short", env, "select", () => Buffer.from(text)),
      [],
    );
  for (const bytes of [[0xef], [0xef, 0xbb]]) {
    const result = guarded(() => {
      offeredPairs("@short", env, "select", () => Buffer.from(bytes));
      return handled(0, []);
    });
    assert.equal(result.kind, "handled");
    assert.equal(result.exitCode, 1);
  }
});

void test("unsafe discovery files refuse before creating state", () => {
  const root = mkdtempSync(join(tmpdir(), "unsafe-offers-"));
  try {
    const home = join(root, "home");
    mkdirSync(home);
    const env: RoutingEnv = {
      cwd: root,
      assetsPath: join(home, "assets.yaml"),
      repoRoot: root,
      env: {},
    };
    writeFileSync(join(root, "large"), Buffer.alloc(1024 * 1024 + 1));
    for (const path of ["large", "/dev/null"]) {
      const before = readdirSync(home);
      const result = guarded(() => {
        offeredPairs(`@${path}`, env, "defer");
        return handled(0, []);
      });
      assert.equal(result.kind, "handled");
      assert.equal(result.exitCode, 1);
      assert.ok(result.stdout.includes("action: provide a readable regular --available file"));
      assert.deepEqual(readdirSync(home), before);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
