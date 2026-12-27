import { testHistory, type Setup } from "../../tooling/parity/history-fixture.ts";

const line = (row: Record<string, unknown>): string => JSON.stringify(row) + "\n";
const ARCHIVE = "ledger.jsonl.archive-0000000000000001";
const ledger = (body: string): Setup => ({ home: { "ledger.jsonl": body } });
const RICH = line({ event: "complete", ref: "item-1", model: "quartz" });

const FOLLOWUPS = `providers:
  - id: claude
    policy: normal
    efforts: [low, high]
    max_concurrent: 2
    groups:
      - name: main
        status: ok
followups:
  - ref: PR-1
    kind: review
  - ref: PR-1
  - ref: gone
    kind: ci
  - ref: "  spaced item  "
    kind: review
`;

const MODELS_NOW = ["--models", "--json", "--now", "2026-02-01T00:00:00Z"];
const MODEL_EVENTS = {
  cacheOff: true,
  home: {
    "assets.yaml": FOLLOWUPS,
    [ARCHIVE]: line({ event: "model-drift", model: "quartz", ts: "2026-01-02T01:00:00Z" }),
    "ledger.jsonl":
      line({ event: "model-drift", model: "quartz", ts: "2026-01-02T02:00:00+01:00" }) +
      line({ event: "model-drift", model: 'quartz"2', ts: "2026-01-02T01:00:00Z" }) +
      line({ event: "model-open", ts: "2026-01-01T00:00:00Z" }) +
      line({ event: "effort-promotion", model: "future", ts: "2026-02-01T00:00:01Z" }),
  },
} satisfies Setup;

await testHistory(
  [
    ["models", ["--models"], {}],
    ["models with assets", ["--models"], { home: { "assets.yaml": FOLLOWUPS } }],
    [
      "models with a local catalog",
      MODELS_NOW,
      { home: { "catalog.local.yaml": "models:\n  - id: own\n" } },
    ],
    ["models with read-only event history", MODELS_NOW, MODEL_EVENTS],
    ["models text with read-only event history", ["--models"], MODEL_EVENTS],
    ["models ignores ref", ["--models", "--ref", "x", "--last", "1", "--risk", "low"], {}],
    ["models role refusal", ["--models", "--role", "reviewer"], {}],
    ["models json", ["--models", "--json", "--now", "2026-01-02T03:04:05+05:30"], {}],
    ["models json zulu", ["--models", "--json", "--now=2026-01-01T00:00:00Z"], {}],
  ],
  [
    ["models with a ledger", ["--models"], ledger(RICH)],
    ["models with an empty ledger", ["--models"], ledger("")],
    [
      "models with unreadable assets",
      ["--models"],
      { home: { "assets.yaml": Buffer.from([0xff]) } },
    ],
    [
      "models with linked assets",
      ["--models"],
      { home: { real: FOLLOWUPS }, links: { "assets.yaml": "real" } },
    ],
    [
      "models with a malformed local catalog",
      MODELS_NOW,
      { home: { "catalog.local.yaml": "models: [1]\n" } },
    ],
    [
      "models with a cached result",
      MODELS_NOW,
      { home: { "ledger.jsonl.model-views-cache.json": "{}" } },
    ],
    [
      "models with statistical evidence and no cache",
      MODELS_NOW,
      { ...ledger(RICH), cacheOff: true },
    ],
    [
      "models with snapshots and no cache",
      MODELS_NOW,
      {
        ...ledger(line({ event: "model-snapshot", model: "m", ts: "2026-01-01T00:00:00Z" })),
        cacheOff: true,
      },
    ],
    ["models with quality events", ["--models", "--quality-events"], {}],
    ["models all", ["--models", "--all"], {}],
    ["models json without now", ["--models", "--json"], {}],
    ["models json refusal", ["--models", "--json", "--role", "reviewer"], {}],
    // The UTC instant is in year 10000, where Python raises OverflowError.
    ["models past year 9999", ["--models", "--now", "9999-12-31T23:59:59-00:01"], {}],
    ["models json past year 9999", ["--models", "--json", "--now=9999-12-31T23:59:59-00:01"], {}],
  ],
);
