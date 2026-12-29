import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { guardDefer } from "../../../tooling/parity/write-guard.ts";
import { runPolicy } from "./entry.ts";

// `policy --check` against the real orch.py on the same files. A handled case must match stdout,
// stderr and exit code byte for byte; a `defers` case pins why the engine hands over to Python.
const root = new URL("../../../../", import.meta.url).pathname;
const orch = join(root, "skills/agent-orchestration/scripts/orch.py");

type Case = {
  name: string;
  /** Lines of `.agents/orchestration.md`. */
  policy?: string[];
  assets?: string;
  harness?: string;
  explicit?: string[];
  /** Files below the working directory. */
  files?: Record<string, string>;
  links?: Record<string, string>;
  args?: string[];
  /** The reason the engine must give, for a case it hands over. */
  defers?: string;
  /** Text Python must print, so a case cannot pass on an unrelated answer. */
  says?: string;
};

const STRUCTURE = "assets structure needs Python";
const LINK = "link target needs Python";

const prefs = (...lines: string[]): string =>
  ["preferences:", ...lines.map((line) => "  " + line), ""].join("\n");
const overlay = (...lines: string[]): string =>
  ["harnesses:", "  codex:", ...lines.map((line) => "    " + line), ""].join("\n");
const codex = (name: string, assets: string, rest: Partial<Case> = {}): Case => ({
  name: "overlay: " + name,
  assets: "providers:\n  - id: openai\n" + assets,
  harness: "codex",
  policy: ["- Implement: a"],
  ...rest,
});
const link = (name: string, text: string, rest: Partial<Case> = {}): Case => ({
  name: "link: " + name,
  policy: ["- Implement: " + text],
  files: { "docs/guide.md": "x\n", "docs/SKILL.md": "x\n", "a b.md": "x\n", "ñ.md": "x\n" },
  ...rest,
});

const HOST = [
  "version: 1",
  "updated: 2026-11-20T09:00:00+00:00",
  "preferences:",
  "  tick: {interval_minutes: 10}",
  "  retro:",
  "    cap_exempt_severity: high",
  "    upstream_auto: [example/widgets]",
  "  models: {avoid: [some-model]}",
  "providers:",
  "  - id: openai",
  "    status: ok",
  "    aliases: {t3: [second-account]}",
  "    groups:",
  "      - {name: main, models: [m-1], used_percent: 10}",
  "followups:",
  "  - kind: resume",
  '    note: "x: y"',
  "",
].join("\n");
const HOST_POLICY = [
  "- Implement: follow [AGENTS.md](../AGENTS.md), see [docs](https://example.com/x).",
  "  Second line with [the guide](docs/guide.md#part) and `[code](nowhere.md)`.",
  "- Merge-queue: on",
  '- Retro lanes: {"default": "reviewed-pr", "tools/**": "owner-decision"}',
  '- Retro: {"max_groups_per_day": 8}',
  "- Retro land: `tool land --ref X`",
  "- High risk: tools/**; class:release publishing",
];
const HOST_FILES = { "AGENTS.md": "# Agents\n", "docs/guide.md": "x\n" };

const measuredPolicy: Case[] = [
  ...["off", "critical", "high", "Off", "none", null, false].map((value) => ({
    name: `repository cap exemption ${JSON.stringify(value)}`,
    policy: [`- Retro: ${JSON.stringify({ cap_exempt_severity: value })}`],
    says: ["off", "critical", "high"].includes(String(value))
      ? "ok: "
      : "fix Retro.cap_exempt_severity",
  })),
  ...["  - Retro:", "+ Retro:", "Retro:", "| Retro:", "\ufeff- Retro:", "| Retro |"].map(
    (line) => ({
      name: `malformed repository declaration ${line}`,
      files: {
        "AGENTS.md": `## Orchestration\n${line} {"cap_exempt_severity":"off"}\n- Repo-name: demo-app\n`,
      },
      says: "fix the retro policy",
    }),
  ),
  ...[
    ["{refresh_tokens: null}", "disabled"],
    ["{refresh_tokens: 75003}", "reached 75003"],
    ["{refresh_percent: 80}", "below 80003"],
    ["{refresh_percent: 80.0}", "warn: invalid context.refresh_percent"],
    ["{refresh_tokens: 75003.0}", "warn: invalid context.refresh_tokens"],
  ].map(([context, says]) => ({
    name: `context preference ${context}`,
    assets: `preferences: {context: ${context}}\n`,
    args: ["--no-check", "--context-window", "100003", "--context-tokens", "75003"],
    says: says ?? "",
  })),
  {
    name: "project context warning falls back to an integer in a flow map",
    policy: ['- Context: {"refresh_tokens":0}'],
    assets: "preferences: {context: {refresh_tokens: 200000}}\n",
    args: ["--no-check", "--context-tokens", "200000"],
    says: "warn: context policy unavailable",
  },
  ...[
    [
      "tabbed active harness",
      "harnesses:\n\tdemo:\n    preferences: {retro: {cap_exempt_severity: off}}\n",
      "invalid indentation",
    ],
    [
      "ignored active dotted key",
      "harnesses:\n  other:\n    a: 1\n      demo.preferences.retro: {cap_exempt_severity: off}\n",
      "invalid indentation",
    ],
    [
      "inactive duplicate",
      "harnesses: {inactive: {preferences: {retro: {cap_exempt_severity: off, cap_exempt_severity: critical}}}}\n",
      "ok: ",
    ],
    [
      "inactive over-indentation",
      "harnesses:\n  other:\n    a: 1\n      over-indented prose\n",
      "ok: ",
    ],
    [
      "active invalid lane",
      "harnesses: {demo: {preferences: {retro: {default_lane: null}}}}\n",
      "fix harnesses.demo.preferences.retro.default_lane",
    ],
    [
      "active override cannot mask base",
      "preferences: {retro: {cap_exempt_severity: null}}\nharnesses: {demo: {preferences: {retro: {cap_exempt_severity: critical}}}}\n",
      "set preferences.retro.cap_exempt_severity",
    ],
    [
      "unrelated provider field",
      "providers: [{id: example, groups: [{models: 5}]}]\nharnesses: {demo: {preferences: {retro: {cap_exempt_severity: critical}}}}\n",
      "ok: ",
    ],
  ].map(([name, assets, says], index) => ({
    name: `explicit harness: ${name}`,
    explicit: index % 2 === 0 ? ["--harness", "demo"] : ["--harness=demo"],
    policy: ["- Repo-name: demo-app"],
    assets,
    says: says ?? "",
  })),
];

const cases: Case[] = [
  ...measuredPolicy,
  ...(
    [
      ["Usage", '{"flag_unapproved_fast":true}', '{"flag_unapproved_fast":"yes"}'],
      [
        "Worktrees",
        '{"retire":"auto","min_idle_hours":0,"advise_over":3}',
        '{"min_idle_hours":-1}',
      ],
      ["Release", '{"notify":"active-only"}', '{"notify":"sometimes"}'],
      ["Supervision", '{"report_progress":"always"}', '{"report_progress":"never"}'],
      [
        "Tick",
        '{"interval_minutes":2,"jitter_seconds":0,"signals":["abc","x-y"]}',
        '{"interval_minutes":0}',
      ],
      ["Ledger", '{"daily_min_ratio":0.5,"usage_enabled":true}', '{"usage_enabled":1}'],
      ["Board", '{"language":"en-US","stale_hours":3,"reconcile":false}', '{"stale_hours":0}'],
      ["Prod", "deploy*; prod/*", "deploy* prod/*"],
      ["Review-signal", "status:review/cross-family/<PR>", "status:review/cross-family/123"],
      [
        "Supervision",
        '{"child_health":{"repeat_friction":2,"window_hours":1}}',
        '{"child_health":{"repeat_friction":1}}',
      ],
      [
        "Tick",
        '{"stall_minutes_by_work_type":{"build_1":3}}',
        '{"stall_minutes_by_work_type":{"Build":1}}',
      ],
      [
        "Ledger",
        '{"friction_default_category":"navigation","friction_default_severity":"P2"}',
        '{"friction_default_severity":"P4"}',
      ],

      ["Prod-remote", "origin-1", "bad..name"],
      ["Merged-result check", '["npm","test"]', "[]"],
      ["Merged-result env", '["FOO","_BAR2"]', '["not-valid"]'],
    ] as const
  ).flatMap(([key, valid, invalid]) =>
    [valid, invalid].map((value) => ({
      name: `typed ${key}: ${value}`,
      policy: [`- ${key}: ${value}`],
    })),
  ),
  {
    name: "typed Review-options",
    policy: [
      '- Review-options: {"round_counting":"patch","on_cap":"ask","block_followups_before_cap":true,"chain_automatic_merges":false,"max_self_passes":0,"allow_authorized_exception":true,"text_only_paths":["docs/a"]}',
    ],
  },
  {
    name: "very large Review-options integer defers",
    policy: ['- Review-options: {"max_self_passes":' + "9".repeat(400) + "}"],
    defers: "non-finite JSON number",
  },
  {
    name: "invalid Review-options",
    policy: ['- Review-options: {"round_counting":"bad"}'],
    defers: "strict policy options",
  },
  {
    name: "unknown Tick option",
    policy: ['- Tick: {"future_option":{}}'],
  },
  { name: "host shape", assets: HOST, policy: HOST_POLICY, files: HOST_FILES, says: "ok: " },
  {
    name: "host shape --full",
    assets: HOST,
    policy: HOST_POLICY,
    files: HOST_FILES,
    args: ["--full"],
  },
  { name: "host shape without a policy", assets: HOST, says: "no policy found" },
  {
    name: "host shape inside a harness",
    assets: HOST + "harnesses:\n  codex:\n    preferences: {retro: {default_lane: direct}}\n",
    harness: "codex",
    policy: HOST_POLICY,
    files: HOST_FILES,
    says: "ok: ",
  },
  {
    name: "a policy in AGENTS.md",
    files: {
      "AGENTS.md": "## Orchestration\n- PR: [a](docs/a.md) [b](../docs/a.md)\n",
      "docs/a.md": "",
    },
    says: "PR: broken link '../docs/a.md'",
  },
  { name: "no assets file", policy: ["- Implement: a"] },

  link("missing", "[x](missing.md) and [y](../gone/z.md)", { says: "broken link 'missing.md'" }),
  link("relative to the policy file", "[x](../docs/guide.md) [y](guide.md)", {
    says: "broken link 'guide.md'",
  }),
  link("image with a title and angle brackets", '![x](<docs/none.md> "t") [y]( docs/guide.md )', {
    says: "'docs/none.md'",
  }),
  link("schemes, hosts and fragments", "[a](mailto:x) [b](//h/x) [c](#top) [d](x-y+z.1:q)"),
  link("from the repository root", "[a](/docs/guide.md) [b](//docs/x) [c](/nope)", {
    says: "'/nope'",
  }),
  link("percent escapes", "[a](a%20b.md) [b](%C3%B1.md) [c](no%20file.md)", {
    says: "'no%20file.md'",
  }),
  link("bad percent escape", "[a](100%.md)", { defers: LINK }),
  link("escaped NUL", "[a](a%00.md)", { defers: LINK }),
  link("in a code span", "`[a](none.md)` [b](docs/guide.md)", { says: "ok: " }),
  link("trailing slash", "[a](docs/) [b](docs/guide.md/) [c](/docs/guide.md/)"),
  link("a quote in the target", "[a](it's.md)", { says: `"it's.md"` }),
  link("the repository itself", "[a](..) [b](.)"),
  link("SKILL.md that is a file", "[a](docs/SKILL.md)", { says: "ok: " }),
  link("SKILL.md that is a directory", "[a](d/SKILL.md)", {
    files: { "d/SKILL.md/x": "" },
    says: "linked SKILL.md does not exist: 'd/SKILL.md'",
  }),
  link("a symlink that leaves the repository", "[a](out) [b](in)", {
    links: { out: "/bin/sh", in: "docs" },
    files: { "docs/guide.md": "x\n" },
    says: "broken link 'out'",
  }),
  link("a dangling and a looping symlink", "[a](gone) [b](loop)", {
    links: { gone: "nowhere", loop: "loop" },
    says: "'loop'",
  }),
  link("a path below a file", "[a](docs/guide.md/x)", { says: "'docs/guide.md/x'" }),
  {
    name: "link: errors keep the field order",
    policy: ["- PR: [a](n1)", "- Rebalance: never", "- Land: [b](n2)", "- Merge-queue: [c](n3)"],
    says: "PR: broken link 'n1' (not found in repo)\nerror: Rebalance",
  },
  {
    name: "link: more than ten",
    policy: ["- PR: " + Array.from({ length: 12 }, (_, at) => `[a](n${at})`).join(" ")],
    says: "more (rerun with --full)",
  },
  {
    name: "link: plain policy does not check links",
    policy: ["- PR: [a](n1)"],
    args: ["--no-check"],
    says: "ok: ",
  },

  ...(
    [
      ["empty", prefs("retro:"), "ok: "],
      ["not a map", prefs("retro: high"), "write preferences.retro as a map"],
      ["a list", prefs("retro: [a]"), "write preferences.retro as a map"],
      ["unknown keys", prefs("retro: {zz: 1, cap: 2, it's: 3}"), "unknown keys"],
      ["severity", prefs("retro: {cap_exempt_severity: medium}"), "expected off, critical, high"],
      ["null severity", prefs("retro: {cap_exempt_severity: }"), "to one of"],
      ["lane", prefs("retro: {default_lane: fast}"), "fix preferences.retro.default_lane"],
      ["null lane", prefs("retro: {default_lane: null}"), "default_lane"],
      ["values it leaves alone", prefs("retro: {max_groups_per_day: 0}"), "ok: "],
    ] as const
  ).map(([name, assets, says]) => ({
    name: "retro preferences: " + name,
    assets,
    says,
    policy: ["- Implement: [x](gone.md)".replace("gone.md", says === "ok: " ? "#a" : "gone.md")],
  })),
  {
    name: "retro preferences: quoted assets path",
    args: ["--assets", "my assets/it's.yaml"],
    files: { "my assets/it's.yaml": prefs("retro: 1") },
    says: "--assets 'my assets/it'\"'\"'s.yaml'",
  },
  {
    name: "retro preferences: non-ASCII unknown key",
    assets: prefs("retro: {ñ: 1}"),
    says: "unknown keys 'ñ'",
  },

  codex("clean", overlay("preferences: {retro: {cap_exempt_severity: off}}"), { says: "ok: " }),
  codex("severity", overlay("preferences: {retro: {cap_exempt_severity: low}}"), {
    says: "harnesses.codex.preferences.retro.cap_exempt_severity",
  }),
  codex("unknown key", overlay("preferences:", "  retro:", "    cap: 1"), {
    says: "in harnesses.codex.preferences.retro (valid",
  }),
  codex("base before overlay", prefs("retro: 1") + overlay("preferences: {retro: 2}"), {
    says: "write preferences.retro as a map",
  }),
  codex("retro preferences of another harness", overlay("preferences: {retro: 2}"), {
    harness: "t3",
    says: "ok: ",
  }),
  codex("no harness detected", overlay("preferences: {retro: 2}", "bogus: 1"), {
    harness: "",
    says: "ok: ",
  }),
  codex(
    "every known section",
    overlay(
      "providers: {openai: {service_tier: fast, effort_key: effort}}",
      'preferences: {review: {cross_family_high_risk: "strict"}}',
      "routines:",
      "  tick:",
      "    interval_minutes: 5",
      "adapters: {snapshot: codex, dispatch: t3}",
      "discovery_command: x",
      "discovery_profile: y",
    ),
    { says: "ok: " },
  ),
  codex("a provider named like the harness", "harnesses: {t3: {providers: {codex: {}}}}\n", {
    says: "ok: ",
  }),
  codex("no overlays at all", "harnesses:\n", { says: "ok: " }),

  // Structures Python repairs, one per rule. Only Python words these.
  ...(
    [
      ["harnesses as a list", "harnesses: [codex]\n", "write harnesses as a map"],
      ["prefixed harness", "harnesses: {harnesses.codex: {}}\n", "drop the harnesses. prefix"],
      ["dotted harness", "harnesses: {codex.retro: {}}\n", "move dotted harness key"],
      ["harness at the top level", "codex: {}\nharnesses: {}\n", "place codex directly"],
      ["harness in a harness", "harnesses: {t3: {codex: {}}}\n", "place codex directly"],
      [
        "nested harness with retro",
        "harnesses: {t3: {providers: {codex: {retro: 1}}}}\n",
        "place codex directly",
      ],
      [
        "nested dotted harness",
        "harnesses: {t3: {providers: [{codex.x: 1}]}}\n",
        "place codex directly",
      ],
      ["harnesses.preferences", "harnesses: {preferences: {retro: {}}}\n", "under a harness"],
      ["overlay that is not a map", "harnesses: {codex: 1}\n", "write harnesses.codex as a map"],
      ["overlay preference", overlay("preference: {}"), "rename harnesses.codex.preference"],
      ["overlay retro", overlay("retro: {}"), "move or rename harnesses.codex.retro"],
      ["overlay preferences list", overlay("preferences: [a]"), "codex.preferences as a map"],
      ["overlay null preferences", overlay("preferences:"), "preferences: must be a map"],
      ["unknown overlay key", overlay("bogus: 1"), "unknown key 'bogus'"],
      ["null providers", overlay("providers:"), "providers: must be a map"],
      ["unknown provider", overlay("providers: {other: {}}"), "not a canonical provider"],
      ["provider that is not a map", overlay("providers: {openai: 1}"), "must be a map"],
      ["provider key", overlay("providers: {openai: {x: 1}}"), "unknown key 'x'"],
      ["provider tier", overlay("providers: {openai: {service_tier: slow}}"), "service_tier"],
      ["provider effort", overlay('providers: {openai: {effort_key: " "}}'), "effort_key"],
      ["overlay models", overlay("preferences: {models: {}}"), "move it to base preferences"],
      ["overlay approvals", overlay("preferences: {approved_fast: []}"), "shared approvals"],
      ["overlay review", overlay("preferences: {review: 1}"), "review: must be a map"],
      [
        "overlay cross family",
        overlay("preferences: {review: {cross_family_high_risk: maybe}}"),
        "cross_family_high_risk",
      ],
      ["routine", overlay("routines: {tock: {}}"), "unknown key 'tock'"],
      ["routine key", overlay("routines: {tick: {x: 1}}"), "unknown key 'x'"],
      ["routine value", overlay("routines: {tick: {interval_minutes: 0}}"), "positive integer"],
      ["routine float", overlay("routines: {tick: {interval_minutes: 5.0}}"), "positive integer"],
      ["adapter", overlay("adapters: {x: t3}"), "unknown key 'x'"],
      ["adapter value", overlay("adapters: {snapshot: claude}"), "adapters.snapshot"],
      ["top-level retro", "retro: {}\n", "move or rename retro to preferences.retro"],
      ["top-level dotted retro", "retro.cap: 1\n", "move the dotted key"],
      ["preference", "preference: {}\n", "rename preference to preferences"],
      ["preferences list", "preferences: [a]\n", "write preferences as a map"],
      ["loose severity", prefs("cap_exempt_severity: high"), "retro.cap_exempt_severity"],
      ["preferences.retros", prefs("retros: {}"), "move or rename preferences.retros"],
    ] as const
  ).map(([name, assets, says]) => codex("repairs " + name, assets, { says, defers: STRUCTURE })),
  codex("a harness name Python refuses", "harnesses: {a b: {}}\n", {
    harness: "a b",
    says: "expected a harness ID",
    defers: STRUCTURE,
  }),

  // Text the YAML reader of either side drops or that only Python diagnoses.
  ...(
    [
      ["duplicate key", "preferences:\npreferences: {}\n", "duplicate key"],
      ["duplicate flow key", prefs("retro: {default_lane: direct, default_lane: x}"), "duplicate"],
      ["discarded lines", "a: 1\n    retro: 2\n", "invalid indentation"],
      ["own-line flow map", "preferences:\n  {retro: {}}\n", "unsupported flow map"],
      ["dropped preferences", "  a: 1\npreferences: {}\n", "invalid indentation at preferences"],
      ["preferences after {}", "{}\npreferences: {}\n", "invalid indentation at preferences"],
      ["repeated flow preferences", "{preferences: {}, preferences: {}}\n", "duplicate key"],
      ["retro after {}", "{}\nretro: 1\n", "invalid indentation at retro"],
      ["a dropped severity", "  a: 1\ncap_exempt_severity: off\n", "at cap_exempt_severity"],
      ["dropped harnesses", "  a: 1\nharnesses: {}\n", "invalid indentation at harnesses"],
      ["a dropped preference", "  a: 1\npreference: {}\n", "invalid indentation at preference"],
      ["tagged flow map", "preferences:\n  !x {retro: {}}\n", "unsupported flow map"],
    ] as const
  ).map(([name, assets, says]) => ({ name: "markup: " + name, assets, says })),
  // Nearly the same text, which Python takes without a diagnostic that asks for a repair.
  ...(
    [
      ["a comment about retro", "# retro\nfoo: 1\nfoo: 2 # retro\n"],
      ["a colon line under a key", prefs("retro: {}") + "a:\n  b: 1\n  : 2\n"],
      ["a colon line further left", prefs("retro: {}") + "a:\n  b\n: 2\n"],
      ["a word above a key", prefs("retro: {}") + "a:\n  b\n  c: 1\n"],
    ] as const
  ).map(([name, assets]) => ({ name: "markup: " + name, assets, says: "ok: " })),
  {
    name: "markup: tab indentation",
    assets: "preferences:\n\tretro: {}\n",
    says: "invalid indentation",
  },

  codex("split key", "harnesses:\n  codex\n  : {}\n", {
    says: "invalid indentation",
  }),
  codex("a float elsewhere", "low: 5.0\n" + overlay("routines: {tick: {interval_minutes: 6}}"), {
    says: "ok: ",
  }),
  {
    name: "publish mode repair",
    policy: ["- Publish-mode: now", "- PR: [a](n1)"],
    says: "run orch.py policy --check --repo '/",
  },
  {
    name: "duplicate publish mode repair",
    policy: ["- Publish-mode: draft+hold", "- Publish-mode: ready+hold"],
    says: "remove duplicate Publish-mode",
  },
  {
    name: "Prod negated glob class !",
    policy: ["- Prod: deploy[!a]"],
    says: "negated character class",
    defers: "negated glob class in Prod",
  },
  {
    name: "Prod negated glob class ^",
    policy: ["- Prod: deploy[^a]"],
    says: "negated character class",
    defers: "negated glob class in Prod",
  },
  {
    name: "Prod whitespace with negated glob class",
    policy: ["- Prod: deploy[!a] prod/*"],
    says: "negated character class",
    defers: "negated glob class in Prod",
  },
  {
    name: "retro repair",
    policy: ["- Retro:"],
    says: "fix the retro policy",
  },
];

function lay(dir: string, files: Record<string, string>): void {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
}

const listing = (dir: string): string[] => readdirSync(dir, { recursive: true }).map(String).sort();

function standalone(argv: string[], cwd: string, env: NodeJS.ProcessEnv) {
  const {
    status: exitCode,
    stdout,
    stderr,
  } = spawnSync(process.execPath, [join(root, "engine/src/cli.ts"), ...argv], {
    cwd,
    encoding: "utf8",
    env: { ...env, AO_ALLOW_PYTHON: "0", AO_ENGINE: "ts", AO_NO_DAEMON: "1" },
  });
  return { kind: "handled", exitCode, stdout, stderr };
}

function check(spec: Case, sandbox: string): void {
  // A quoted directory name keeps the repair commands honest.
  const work = join(sandbox, "work dir");
  const assets = join(sandbox, "assets.yaml");
  mkdirSync(work);
  if (spec.assets !== undefined) writeFileSync(assets, spec.assets);
  const lines = spec.policy === undefined ? {} : { ".agents/orchestration.md": spec.policy };
  lay(work, { ...spec.files, ...(spec.policy && { ".agents/orchestration.md": "" }) });
  for (const [name, text] of Object.entries(lines)) lay(work, { [name]: text.join("\n") + "\n" });
  for (const [name, target] of Object.entries(spec.links ?? {}))
    symlinkSync(target, join(work, name));
  const extra = spec.args ?? [];
  const mode = extra.includes("--no-check") ? [] : ["--check"];
  const argv = ["--repo", ".", ...mode, ...extra.filter((arg) => arg !== "--no-check")];
  const env = {
    PATH: process.env.PATH,
    HOME: sandbox,
    AGENT_ORCHESTRATION_ASSETS: assets,
    AGENT_ORCHESTRATION_HARNESS: spec.harness ?? "",
    LANG: "C.UTF-8",
    PYTHONDONTWRITEBYTECODE: "1",
  };
  const before = listing(sandbox);
  const given = [...argv];
  const cli = [...(spec.explicit ?? []), "policy", ...argv];
  const actual =
    spec.explicit === undefined
      ? guardDefer(cli, () => runPolicy(argv, { cwd: work, assetsPath: assets, env }))
      : standalone(cli, work, env);
  assert.deepEqual(argv, given, "the engine leaves the arguments intact");
  assert.deepEqual(listing(sandbox), before, "the engine writes nothing");
  const python = spawnSync("python3", ["-I", orch, ...cli], {
    cwd: work,
    encoding: "utf8",
    env,
  });
  assert.ok(python.stdout.includes(spec.says ?? ""), python.stdout + python.stderr);
  if (spec.defers !== undefined) {
    assert.deepEqual(actual, { kind: "defer", reason: spec.defers });
    return;
  }
  const { status: exitCode, stdout, stderr } = python;
  assert.deepEqual(actual, { kind: "handled", exitCode, stdout, stderr });
}

for (const spec of cases)
  void test("policy --check " + spec.name, () => {
    const sandbox = realpathSync(mkdtempSync(join(tmpdir(), "policy-check-")));
    try {
      check(spec, sandbox);
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });

void test("policy --check of this repository", () => {
  const policy = join(root, ".agents/orchestration.md");
  assert.ok(readFileSync(policy, "utf8").includes("](../AGENTS.md)"));
  const sandbox = mkdtempSync(join(tmpdir(), "policy-check-"));
  try {
    const assets = join(sandbox, "assets.yaml");
    writeFileSync(assets, HOST);
    const env = { PATH: process.env.PATH, HOME: sandbox, AGENT_ORCHESTRATION_ASSETS: assets };
    const argv = ["--repo", root, "--check"];
    const actual = runPolicy(argv, { cwd: sandbox, assetsPath: assets, env });
    const python = spawnSync("python3", ["-I", orch, "policy", ...argv], {
      cwd: sandbox,
      encoding: "utf8",
      env: { ...env, LANG: "C.UTF-8", PYTHONDONTWRITEBYTECODE: "1" },
    });
    const { status: exitCode, stdout, stderr } = python;
    assert.deepEqual(actual, { kind: "handled", exitCode, stdout, stderr });
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});
