// Suite 1 defer-shape and layout-error differential tests for K2b assets.yaml primitives (#618).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

import { splitLines } from "../../core/yaml.ts";
import { deferralReason } from "../shared/result.ts";
import { admitAssetsMapping, editProviderLines, pyJsonDumps } from "./entry.ts";

const SEED = 0x0618_a2b1;
const SEED_LABEL = `seed=0x${SEED.toString(16)}`;
const REPO_ROOT = new URL("../../../../", import.meta.url);
const NOW = "2026-12-25T00:00:00+00:00";

const LAYOUT_ERROR_CASES = [
  { label: "providers-null", rawText: "version: 1\nproviders: null\n", pid: "codex" },
  { label: "providers-scalar", rawText: "version: 1\nproviders: bad\n", pid: "codex" },
  {
    label: "quoted-id",
    rawText: 'version: 1\nproviders:\n  - id: "codex"\n    status: ok\n',
    pid: "codex",
  },
  {
    label: "flow-provider-entry",
    rawText: "version: 1\nproviders:\n  - {id: codex, status: ok}\n",
    pid: "codex",
  },
];

const DEFER_TEXT_CASES: readonly [label: string, text: string][] = [
  ["bom-start", "\ufeffversion: 1\nproviders:\n"],
  ["bom-mid", "version: 1\n# \ufeff\nproviders:\n"],
  ["crlf", "version: 1\r\nproviders:\r\n"],
  ["lone-cr", "version: 1\rproviders:\n"],
  ["ctrl-vt", "version: 1\x0b\nproviders:\n"],
  ["ctrl-ff", "version: 1\x0c\nproviders:\n"],
  ["ctrl-1c", "version: 1\x1c\nproviders:\n"],
  ["ctrl-1d", "version: 1\x1d\nproviders:\n"],
  ["ctrl-1e", "version: 1\x1e\nproviders:\n"],
  ["nel-85", "version: 1\x85\nproviders:\n"],
  ["ls-2028", "version: 1\u2028\nproviders:\n"],
  ["ps-2029", "version: 1\u2029\nproviders:\n"],
  ["anchor-flow", "version: 1\nproviders:\n  - id: codex\n    tags: &a [1]\n"],
  ["alias-scalar", "version: 1\nproviders:\n  - id: codex\n    tags: *a\n"],
  ["tag-flow", "version: 1\nproviders:\n  - id: codex\n    tags: !custom [1]\n"],
  ["anchor-scalar", "version: 1\nproviders:\n  - id: codex\n    note: &n hello\n"],
  ["anchor-in-flow", "version: 1\nproviders:\n  - id: codex\n    tags: [&n 1]\n"],
  ["block-scalar-pipe", "version: 1\nproviders:\n  - id: codex\n    note: |\n      hi\n"],
  ["block-scalar-fold", "version: 1\nproviders:\n  - id: codex\n    note: >\n      hi\n"],
  ["providers-flow-empty", "version: 1\nproviders: []\n"],
  ["providers-flow-list", "version: 1\nproviders: [{id: codex, status: ok}]\n"],
  ["providers-flow-map", "version: 1\nproviders: {}\n"],
  ["providers-flow-multi", "version: 1\nproviders: [\n  {id: codex}\n]\n"],
  ["followups-flow-multi", "version: 1\nproviders:\nfollowups: [\n  {id: f1}\n]\n"],
  ["followups-flow-map-multi", "version: 1\nproviders:\nfollowups: {\n  a: 1\n}\n"],
  ["harnesses-overlay", "version: 1\nharnesses:\n  claude:\n    policy: normal\nproviders:\n"],
  ["top-level-list", "- id: codex\n"],
  ["duplicate-ids", "version: 1\nproviders:\n  - id: codex\n  - id: Codex\n"],
];

function captureDefer(fn: () => unknown): string | undefined {
  try {
    fn();
    return undefined;
  } catch (err) {
    return deferralReason(err) ?? `non-defer:${err instanceof Error ? err.message : String(err)}`;
  }
}

await test(`Suite 1 defer shapes, layout errors, and json dumps (${SEED_LABEL})`, () => {
  const pyScript = String.raw`
import datetime, json, os, sys, tempfile
sys.path.insert(0, "skills/agent-orchestration/scripts")
import orch, orch_assets_edit
req = json.load(sys.stdin)
errs = []
for c in req["layout"]:
    with tempfile.NamedTemporaryFile("w", encoding="utf-8", suffix=".yaml", delete=False) as fh:
        p = fh.name
        fh.write(c["rawText"])
    try:
        orch_assets_edit.edit_provider(orch, p, c["pid"], {"status": "ok"}, now=datetime.datetime.fromisoformat(req["now"]))
        errs.append({"ok": True})
    except Exception as exc:
        errs.append({"ok": False, "err": type(exc).__name__})
    finally:
        for f in (p, p + ".lock"):
            if os.path.exists(f): os.unlink(f)
ctrl = "".join(chr(c) for c in range(32)) + ' café "\\'
print(json.dumps({"errs": errs, "json": json.dumps({"s": ctrl, "a": [True, False, None, 42]}, ensure_ascii=False)}, ensure_ascii=False))
`;
  const result = spawnSync("python3", ["-c", pyScript], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    env: { ...process.env, PYTHONIOENCODING: "utf-8" },
    input: JSON.stringify({ layout: LAYOUT_ERROR_CASES, now: NOW }),
  });
  assert.equal(result.status, 0, `${SEED_LABEL}: ${result.stderr}`);
  const oracle = JSON.parse(result.stdout) as {
    errs: { ok: boolean; err?: string }[];
    json: string;
  };

  for (const [i, c] of LAYOUT_ERROR_CASES.entries()) {
    const py = oracle.errs[i];
    assert.equal(
      py?.ok === false && py.err === "_AssetsProviderLayoutError",
      true,
      `${SEED_LABEL}: ${c.label}`,
    );
    const reason = captureDefer(() =>
      editProviderLines(splitLines(c.rawText), c.pid, { status: "ok" }, NOW),
    );
    assert.ok(
      reason !== undefined && !reason.startsWith("non-defer:"),
      `${SEED_LABEL}: ${c.label} got ${String(reason)}`,
    );
  }
  for (const [label, text] of DEFER_TEXT_CASES) {
    const reason = captureDefer(() => admitAssetsMapping(text));
    assert.ok(
      reason !== undefined && !reason.startsWith("non-defer:"),
      `${SEED_LABEL}: defer ${label} got ${String(reason)}`,
    );
  }
  const ctrl = Array.from({ length: 32 }, (_, c) => String.fromCharCode(c)).join("") + ' café "\\';
  assert.equal(
    pyJsonDumps({ s: ctrl, a: [true, false, null, 42] }),
    oracle.json,
    `${SEED_LABEL}: pyJsonDumps`,
  );
});
