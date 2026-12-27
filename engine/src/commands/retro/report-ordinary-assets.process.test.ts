// Ordinary assets.yaml files, as `retro-check` meets them on a host: what Python's loader reads
// without a word must be answered here with its bytes, not handed over. Each file that still defers
// is pinned to its reason.
import { pythonRegex } from "../../parity/regex.ts";
import {
  ALIASES,
  answers,
  APP,
  type Case,
  DONE,
  defers,
  EXAMPLE,
  ODD_ASSETS,
  prefs,
  retro,
  withAssets,
} from "./report-harness.process.test.ts";

/** Its bands follow `bypass_severity`. */
const CALM = "ok: no retro for app yet (0 new friction row(s)";
const COMMENT = pythonRegex(String.raw`^\s*#.*\n|\s+#.*$`, "gm");
const daily = (...settings: string[]): string =>
  prefs(`  ledger:\n${settings.map((text) => `    ${text}\n`).join("")}`);
const store = (...settings: string[]): string =>
  prefs(`  evidence_store:\n${settings.map((text) => `    ${text}\n`).join("")}`);
/** One case for each value of a setting. */
const each = (key: string, ...values: string[]): Record<string, string> =>
  Object.fromEntries(values.map((value) => [`${key} ${value}`, retro(`${key}: ${value}`)]));

const NATIVE: Record<string, string> = {
  // The file as a whole
  "an empty file": "",
  "a blank line": "\n",
  "only comments": "# Personal settings\n# nothing yet\n",
  "an empty flow map": "{}\n",
  "an empty flow map without a newline": "{}",
  "an empty flow map after a comment": "# none\n\n{}\n",
  "an empty flow map with a comment": "{}  # none\n",
  "an empty flow map in a document": "---\n{}\n",
  "a document start": "---\nversion: 1\n",
  "a document end": "version: 1\n...\n",
  version: "version: 1\n",
  "version without a newline": "version: 1",
  "the shipped example": EXAMPLE,
  "the shipped example without comments": EXAMPLE.replaceAll(COMMENT, ""),
  "CRLF lines": "version: 1\r\npreferences:\r\n  retro:\r\n    min_gap_hours: 24\r\n",
  "blank lines and comments":
    "version: 1\n\n# prefs\n\npreferences:\n\n  # retro\n  retro:\n\n    min_gap_hours: 24  # a day\n\n",
  "trailing spaces": "version: 1 \npreferences:  \n  retro:  \n    min_gap_hours: 24  \n",
  "a tab before a comment": "version: 1\t# one\n",
  "a byte order mark": "\ufeffversion: 1\n",
  "a Unicode comment": "# configuración — año\nversion: 1\n",
  "an emoji comment": "# ok ✅ 🚀\nversion: 1\n",
  "a Unicode comment and aliases": `# año\n${ALIASES}`,
  "a timestamp": "updated: 2026-11-20T09:00:00+00:00\n",
  "an unknown section": "version: 1\nnotes: mine\n",
  // Maps, lists, quotes and scalars
  "null preferences": "version: 1\npreferences:\n",
  "empty preferences": "preferences: {}\n",
  "null retro settings": prefs("  retro:\n"),
  "empty retro settings": prefs("  retro: {}\n"),
  "retro settings in a flow map": prefs("  retro: {min_gap_hours: 24, bypass_severity: off}\n"),
  "four spaces": "preferences:\n    retro:\n        min_gap_hours: 24\n",
  "double quotes": 'preferences:\n  "retro":\n    "bypass_severity": "high"\n',
  "single quotes": "preferences:\n  'retro':\n    'bypass_severity': 'high'\n",
  "a quoted hash and colon": 'preferences:\n  board:\n    title: "a # b: c"\n',
  "a negative number": prefs("  board:\n    offset: -3\n"),
  "booleans and nulls": prefs("  a: true\n  b: False\n  c: yes\n  d: ~\n"),
  "a list at its key's indent": "providers:\n- id: claude\n- id: codex\n",
  "a list of flow maps": "providers:\n  - {id: claude, plan: Max}\n",
  // Retro settings
  ...each("min_gap_hours", "0", "6", "24", "72"),
  ...each("bypass_severity", "off", "critical", "high", "medium", "low", '"high"', "'low'"),
  ...each("cap_exempt_severity", "off", "critical", "high"),
  ...each("gate_manual_clear_ratio", "0", "0.3", "1", "1.0"),
  ...each("gate_min_resolved", "1", "5"),
  ...each("default_lane", "direct", "reviewed-pr", "owner-decision"),
  ...each("upstream_auto", "[]", "[team/app]", "[team/app, team/lib]"),
  "a block list": retro("upstream_auto:", "  - team/app", "  - team/lib"),
  "advice switches": retro("advise_on_land: true", "advise_on_item_done: false"),
  "daily caps": retro("max_groups_per_day: 3", "reservation_hours: 24", "closed_dedup_days: 14"),
  // Ledger settings
  "repository aliases in a flow map": ALIASES,
  "repository aliases in a block": prefs("  ledger:\n    repo_aliases:\n      old-app: app\n"),
  "no repository alias": daily("repo_aliases: {}"),
  "a single stream": daily("layout: single", "rotate_bytes: 16777216"),
  "no rotation": daily("rotate_bytes: 0"),
  "an index": daily("index: true"),
  "friction defaults": daily("friction_default_category: skill", "friction_default_severity: P3"),
  "the default daily thresholds": daily("daily_min_ratio: 0.5", "daily_min_baseline_rows: 20"),
  "the default daily zone": daily("daily_timezone: local"),
  "a quoted daily zone": daily('daily_timezone: "local"  # or an IANA name'),
  // Providers, harnesses and the other sections
  providers:
    "providers:\n  - id: claude\n    plan: Max\n    models: [claude-opus-5-5]\n  - id: codex\n    plan: Pro\n",
  "a provider alias": "providers:\n  - id: claude\n    aliases: [claudeAgent]\n",
  "a provider alias of a harness":
    "providers:\n  - id: claude\n    aliases: {t3code: [claudeAgent]}\n",
  "a Unicode provider note": 'providers:\n  - id: claude\n    note: "suscripción – máx"\n',
  "a provider's cap": "providers:\n  - id: claude\n    max_concurrent: 3\n",
  "no provider": "providers: []\n",
  "null providers": "providers:\n",
  "no followup": "followups: []\n",
  "a followup": 'followups:\n  - id: f1\n    due: 2026-02-01\n    note: "check: it"\n',
  "no harness overlay": "harnesses: {}\n",
  "models to avoid": prefs("  models:\n    avoid: [gpt-5]\n"),
  "an engine": prefs("  runtime:\n    engine: hybrid\n    slice_overrides: {classify: python}\n"),
  // The report archives only with `--claim` or for a due retro, so the store never acts here.
  "the evidence store off": store("enabled: false"),
  "null evidence store settings": prefs("  evidence_store: null\n"),
  "the evidence store by default": store("enabled: auto", "command: swarmready evidence"),
  "an evidence store on the path": store("enabled: true", 'command: "false"'),
  "an evidence store that is missing": store("enabled: true", "command: no-such-store-command"),
  "an unknown evidence store setting": store("enabled: maybe", "color: red"),
};
await answers(
  Object.entries(NATIVE).map(([name, text]): Case => [name, APP, withAssets(text, DONE), CALM]),
);

const OVERLAY = "harness overlays need Python";
/** Python answers the first ones as usual. */
const HANDED: Record<string, [text: string, reason: string]> = {
  "a null root": ["null\n", "assets are not a mapping"],
  "settings in a root flow map": ["{version: 1}\n", ODD_ASSETS],
  "a block scalar": [prefs("  notes: |\n    one\n    two\n"), ODD_ASSETS],
  "a folded scalar": [prefs("  notes: >\n    one\n    two\n"), ODD_ASSETS],
  "a null harness section": ["harnesses:\n", OVERLAY],
  "a harness overlay": [
    "harnesses:\n  codex:\n    preferences:\n      new_conversations: allow\n",
    OVERLAY,
  ],
  "an unknown section beside aliases": [
    `notes: mine\n${ALIASES}`,
    "assets hold a section that is not modelled",
  ],
  "an empty harness section beside aliases": [
    `harnesses: {}\n${ALIASES}`,
    "assets hold a section that is not modelled",
  ],
  "another daily ratio": [daily("daily_min_ratio: 0.2"), "daily thresholds need Python"],
  "another daily baseline": [daily("daily_min_baseline_rows: 5"), "daily thresholds need Python"],
  "another daily zone": [daily("daily_timezone: UTC"), "time zone needs Python"],
  // Beyond an ordinary file: keys Python drops or an overlay's name, and what it refuses.
  "an empty flow map before a key": ["{}\nversion: 1\n", ODD_ASSETS],
  "an empty flow map after a key": ["version: 1\n{}\n", ODD_ASSETS],
  "an empty flow map below a key": ["preferences:\n  {}\n", ODD_ASSETS],
  "a harness beside an empty section": ["harnesses: {}\nt3:\n  a: 1\n", OVERLAY],
  "an unknown severity": [retro("bypass_severity: P1"), "a retro setting needs Python"],
  "half an hour": [retro("min_gap_hours: 0.5"), "a retro setting needs Python"],
};
await defers(
  Object.entries(HANDED).map(([name, [text, reason]]): Case => [
    name,
    APP,
    withAssets(text, DONE),
    reason,
  ]),
);
