// Suite 1 defer-shape, layout-error, and alias-resolution tests for K2b primitives (#618).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

import { parseYaml, splitLines, type YamlMap, type YamlValue } from "../../core/yaml.ts";
import { deferralReason } from "../shared/result.ts";
import {
  admitAssetsMapping,
  editProviderLines,
  pyJsonDumps,
  resolvePoolId,
  writeApprovalLists,
  yamlScalar,
  type YamlScalarInput,
} from "./entry.ts";

const SEED = 0x0618_a2b1;
const SEED_LABEL = `seed=0x${SEED.toString(16)}`;
const REPO_ROOT = new URL("../../../../", import.meta.url);
const NOW = "2026-12-25T00:00:00+00:00";

const LAYOUT_ERROR_CASES = [
  {
    label: "providers-null",
    rawText: "version: 1\nproviders: null\n",
    pid: "codex",
    reason: "flow-style providers",
  },
  {
    label: "providers-scalar",
    rawText: "version: 1\nproviders: bad\n",
    pid: "codex",
    reason: "flow-style providers",
  },
  {
    label: "quoted-id",
    rawText: 'version: 1\nproviders:\n  - id: "codex"\n    status: ok\n',
    pid: "codex",
    reason: "providers layout error",
  },
  {
    label: "flow-provider-entry",
    rawText: "version: 1\nproviders:\n  - {id: codex, status: ok}\n",
    pid: "codex",
    reason: "providers layout error",
  },
];

const ALIAS_NULL_CASES = [
  ["aliases-empty", "version: 1\nproviders:\n  - id: codex\n    aliases:\n"],
  ["aliases-tilde", "version: 1\nproviders:\n  - id: codex\n    aliases: ~\n"],
  ["aliases-null", "version: 1\nproviders:\n  - id: codex\n    aliases: null\n"],
] as const;

const DEFER_TEXT_CASES: readonly [label: string, text: string, reason: string][] = [
  ["bom-start", "\ufeffversion: 1\nproviders:\n", "assets contain BOM"],
  ["bom-mid", "version: 1\n# \ufeff\nproviders:\n", "assets contain BOM"],
  ["crlf", "version: 1\r\nproviders:\r\n", "assets contain CR"],
  ["lone-cr", "version: 1\rproviders:\n", "assets contain CR"],
  ["ctrl-vt", "version: 1\x0b\nproviders:\n", "assets hold control characters"],
  ["ctrl-ff", "version: 1\x0c\nproviders:\n", "assets hold control characters"],
  ["ctrl-1c", "version: 1\x1c\nproviders:\n", "assets hold control characters"],
  ["ctrl-1d", "version: 1\x1d\nproviders:\n", "assets hold control characters"],
  ["ctrl-1e", "version: 1\x1e\nproviders:\n", "assets hold control characters"],
  ["nel-85", "version: 1\x85\nproviders:\n", "assets holds text Python may read differently"],
  ["ls-2028", "version: 1\u2028\nproviders:\n", "assets holds text Python may read differently"],
  ["ps-2029", "version: 1\u2029\nproviders:\n", "assets holds text Python may read differently"],
  [
    "anchor-flow",
    "version: 1\nproviders:\n  - id: codex\n    tags: &a [1]\n",
    "assets use YAML node syntax",
  ],
  [
    "alias-scalar",
    "version: 1\nproviders:\n  - id: codex\n    tags: *a\n",
    "assets use YAML node syntax",
  ],
  [
    "tag-flow",
    "version: 1\nproviders:\n  - id: codex\n    tags: !custom [1]\n",
    "assets use YAML node syntax",
  ],
  [
    "anchor-scalar",
    "version: 1\nproviders:\n  - id: codex\n    note: &n hello\n",
    "assets use YAML node syntax",
  ],
  [
    "anchor-in-flow",
    "version: 1\nproviders:\n  - id: codex\n    tags: [&n 1]\n",
    "assets use YAML node syntax",
  ],
  [
    "block-scalar-pipe",
    "version: 1\nproviders:\n  - id: codex\n    note: |\n      hi\n",
    "assets use YAML node syntax",
  ],
  [
    "block-scalar-fold",
    "version: 1\nproviders:\n  - id: codex\n    note: >\n      hi\n",
    "assets use YAML node syntax",
  ],
  ["providers-flow-empty", "version: 1\nproviders: []\n", "flow-style providers"],
  [
    "providers-flow-list",
    "version: 1\nproviders: [{id: codex, status: ok}]\n",
    "flow-style providers",
  ],
  ["providers-flow-map", "version: 1\nproviders: {}\n", "flow-style providers"],
  ["providers-flow-multi", "version: 1\nproviders: [\n  {id: codex}\n]\n", "flow-style providers"],
  [
    "followups-flow-multi",
    "version: 1\nproviders:\nfollowups: [\n  {id: f1}\n]\n",
    "multi-line flow followups",
  ],
  [
    "followups-flow-map-multi",
    "version: 1\nproviders:\nfollowups: {\n  a: 1\n}\n",
    "multi-line flow followups",
  ],
  [
    "harnesses-overlay",
    "version: 1\nharnesses:\n  claude:\n    policy: normal\nproviders:\n",
    "harnesses overlay",
  ],
  ["top-level-list", "- id: codex\n", "assets are not a mapping"],
  [
    "duplicate-ids",
    "version: 1\nproviders:\n  - id: codex\n  - id: Codex\n",
    "duplicate provider id",
  ],
  ["aliases-empty", ALIAS_NULL_CASES[0][1], "invalid or scoped provider aliases"],
  ["aliases-tilde", ALIAS_NULL_CASES[1][1], "invalid or scoped provider aliases"],
  ["aliases-null", ALIAS_NULL_CASES[2][1], "invalid or scoped provider aliases"],
  [
    "ambiguous-alias",
    "version: 1\nproviders:\n  - id: a\n    aliases: [shared]\n  - id: b\n    aliases: [SHARED]\n",
    "ambiguous provider alias",
  ],
  [
    "int-float-kv",
    "version: 1\nproviders:\n  - id: codex\n    used_pct: 2.0\n",
    "integer float in assets",
  ],
  [
    "int-float-zero",
    "version: 1\nproviders:\n  - id: codex\n    count: 0.0\n",
    "integer float in assets",
  ],
  [
    "int-float-flow",
    "version: 1\nproviders:\n  - id: codex\n    tags: [1.0, 2]\n",
    "integer float in assets",
  ],
  [
    "int-float-map",
    "version: 1\nproviders:\n  - id: codex\n    m: {a: -3.00}\n",
    "integer float in assets",
  ],
];

const ADMIT_OK_CASES: readonly [label: string, text: string][] = [
  ["quoted-float", 'version: 1\nproviders:\n  - id: codex\n    note: "2.0"\n'],
  ["prefixed-float", "version: 1\nproviders:\n  - id: codex\n    note: v2.0\n"],
  ["semver", "version: 1\nproviders:\n  - id: codex\n    note: 2.0.1\n"],
  ["non-int-float", "version: 1\nproviders:\n  - id: codex\n    used_pct: 1.5\n"],
  ["comment-float", "version: 1\nproviders:\n  - id: codex\n    count: 1 # 2.0\n"],
];

function captureDefer(fn: () => unknown): string | undefined {
  try {
    fn();
    return undefined;
  } catch (err) {
    return deferralReason(err) ?? `non-defer:${err instanceof Error ? err.message : String(err)}`;
  }
}

await test(`Suite 1 defer shapes, layout errors, aliases, and edge guards (${SEED_LABEL})`, () => {
  const pyScript = String.raw`
import datetime, json, os, sys, tempfile
sys.path.insert(0, "skills/agent-orchestration/scripts")
import orch, orch_assets_edit
req = json.load(sys.stdin)
def run_edit(raw, pid, fields, clear=()):
    with tempfile.NamedTemporaryFile("w", encoding="utf-8", suffix=".yaml", delete=False) as fh:
        p = fh.name
        fh.write(raw)
    try:
        orch_assets_edit.edit_provider(orch, p, pid, fields, now=datetime.datetime.fromisoformat(req["now"]), clear_keys=tuple(clear))
        with open(p, encoding="utf-8") as fh:
            return {"ok": True, "text": fh.read()}
    except Exception as exc:
        return {"ok": False, "err": type(exc).__name__}
    finally:
        for f in (p, p + ".lock"):
            if os.path.exists(f): os.unlink(f)
errs = [run_edit(c["rawText"], c["pid"], {"status": "ok"}) for c in req["layout"]]
alias_errs = [run_edit(raw, "codex", {"status": "ok"}) for _, raw in req["aliasNull"]]
blank_guard = run_edit(req["blankGuard"], "codex", {"status": "low"}, ("nested",))
ap = list(req["unindented"]["lines"])
orch_assets_edit._write_approval_lists(orch, ap, req["unindented"]["updates"])
ctrl = "".join(chr(c) for c in range(32)) + ' café "\\'
print(json.dumps({
    "errs": errs,
    "aliasErrs": alias_errs,
    "blankGuard": blank_guard,
    "unindented": ap,
    "json": json.dumps({"s": ctrl, "a": [True, False, None, 42]}, ensure_ascii=False),
}, ensure_ascii=False))
`;
  const blankGuardRaw =
    "version: 1\nproviders:\n  - id: codex\n    nested:\n      a: 1\n\n      b: 2\n    keep: yes\n";
  const unindentedLines = [
    "version: 1",
    "preferences:",
    "  approved_fast:",
    '  - {"old": 1}',
    "",
    "  # comment inside span",
    '  - {"old": 2}',
    "  below_tier: stage",
  ];
  const result = spawnSync("python3", ["-c", pyScript], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    env: { ...process.env, PYTHONIOENCODING: "utf-8" },
    input: JSON.stringify({
      layout: LAYOUT_ERROR_CASES,
      aliasNull: ALIAS_NULL_CASES,
      blankGuard: blankGuardRaw,
      unindented: { lines: unindentedLines, updates: { approved_fast: [{ provider: "codex" }] } },
      now: NOW,
    }),
  });
  assert.equal(result.status, 0, `${SEED_LABEL}: ${result.stderr}`);
  const oracle = JSON.parse(result.stdout) as {
    errs: { ok: boolean; err?: string }[];
    aliasErrs: { ok: boolean; err?: string }[];
    blankGuard: { ok: true; text: string };
    unindented: string[];
    json: string;
  };

  for (const [i, c] of LAYOUT_ERROR_CASES.entries()) {
    const py = oracle.errs[i];
    assert.equal(
      py?.ok === false && py.err === "_AssetsProviderLayoutError",
      true,
      `${SEED_LABEL}: ${c.label}`,
    );
    assert.equal(
      captureDefer(() => editProviderLines(splitLines(c.rawText), c.pid, { status: "ok" }, NOW)),
      c.reason,
      `${SEED_LABEL}: ${c.label}`,
    );
  }
  for (const [i, [label]] of ALIAS_NULL_CASES.entries()) {
    const py = oracle.aliasErrs[i];
    assert.equal(
      py?.ok === false && py.err === "AmbiguousProviderAlias",
      true,
      `${SEED_LABEL}: py ${label}`,
    );
  }
  for (const [label, text, expected] of DEFER_TEXT_CASES) {
    assert.equal(
      captureDefer(() => admitAssetsMapping(text)),
      expected,
      `${SEED_LABEL}: defer ${label}`,
    );
  }
  for (const [label, text] of ADMIT_OK_CASES) {
    assert.equal(
      captureDefer(() => admitAssetsMapping(text)),
      undefined,
      `${SEED_LABEL}: admit ${label}`,
    );
  }

  // Alias precedence over id in resolvePoolId (direct), while admitAssetsMapping defers collision.
  const collision = "version: 1\nproviders:\n  - id: alpha\n  - id: beta\n    aliases: [alpha]\n";
  assert.equal(
    captureDefer(() => admitAssetsMapping(collision)),
    "ambiguous provider alias",
  );
  assert.equal(resolvePoolId(parseYaml(collision) as YamlMap, "alpha"), "beta");

  // Non-scalar values passed to yamlScalar must defer cleanly.
  assert.equal(
    captureDefer(() => yamlScalar([] as unknown as YamlScalarInput)),
    "non-scalar value in list or mapping",
  );
  assert.equal(
    captureDefer(() => yamlScalar(new Map() as unknown as YamlScalarInput)),
    "non-scalar value in list or mapping",
  );

  // Blank-line guard when discarding a nested block matches Python byte-for-byte.
  assert.equal(
    editProviderLines(splitLines(blankGuardRaw), "codex", { status: "low" }, NOW, ["nested"]).join(
      "\n",
    ) + "\n",
    oracle.blankGuard.text,
    `${SEED_LABEL}: blank-line guard`,
  );

  // Unindented list items under a key + blank/comment lines in fieldSpan match Python.
  const updates = new Map<string, YamlValue[]>([
    ["approved_fast", [new Map<string, YamlValue>([["provider", "codex"]])]],
  ]);
  assert.deepEqual(
    writeApprovalLists(unindentedLines, updates),
    oracle.unindented,
    `${SEED_LABEL}: unindented fieldSpan`,
  );

  const ctrl = Array.from({ length: 32 }, (_, c) => String.fromCharCode(c)).join("") + ' café "\\';
  const payload = new Map<string, YamlValue>([
    ["s", ctrl],
    ["a", [true, false, null, 42]],
  ]);
  assert.equal(pyJsonDumps(payload), oracle.json, `${SEED_LABEL}: pyJsonDumps`);
});
