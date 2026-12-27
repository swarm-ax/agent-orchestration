import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";

import { parseYaml } from "../core/yaml.ts";
import { openAssets } from "./assets.ts";
import { openThread } from "./thread.ts";
import type { HostInput } from "./types.ts";

const scripts = join(import.meta.dirname, "../../../skills/agent-orchestration/scripts");
const base = mkdtempSync(join(tmpdir(), "host-layer-"));
after(() => rmSync(base, { recursive: true, force: true }));

function oracle(source: string, input: unknown): unknown {
  const done = spawnSync("python3", ["-I", "-c", source, scripts], {
    input: JSON.stringify(input),
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  assert.equal(done.status, 0, done.stderr);
  return JSON.parse(done.stdout);
}

const accepts = (check: () => unknown): boolean => {
  try {
    check();
    return true;
  } catch {
    return false;
  }
};

const ASSETS = `preferences:
  ledger:
    repo_aliases: {a: b, "owner/b": c, "huerto-añejo": orchard, d/: e}
providers:
  - id: claude
    aliases: {claude-local: [bramble, shared], t3: sorrel}
  - id: codex
    aliases: [thistle]
  - id: Other
    aliases: {codex-local: [shared, both], t3: [both]}
  - id: both
`;

for (const scopes of ["", "harnesses: {}\n"]) {
  void test(`repository and provider aliases resolve as Python does (${scopes.trim() || "base"})`, () => {
    const assetsPath = join(base, "assets.yaml");
    writeFileSync(assetsPath, ASSETS + scopes);
    const repos = ["a", "x/a/", "owner/b", "huerto-añejo", "d", "plain", " spaced "];
    const providers = [
      "claude",
      "CODEX",
      "other",
      "bramble",
      "shared",
      "sorrel",
      "thistle",
      "both",
      "none",
    ];
    const source = `import json,sys
sys.path.insert(0,sys.argv[1])
import orch,orch_harness as h,orch_assets_yaml as y
q=json.load(sys.stdin)
raw=y.parse_assets_yaml(open(q["path"],encoding="utf-8").read())
view=h.effective_assets(raw,q["harness"])
def pool(p):
  try: return view.canonical_provider(p)
  except h.ProviderConfigurationError: return None
al=orch._repo_aliases(raw)
print(json.dumps([[al.get(orch._repo_key(r),orch._repo_key(r)) for r in q["repos"]],[pool(p) for p in q["providers"]]]))`;
    for (const env of [
      {},
      { T3CODE_THREAD_ID: "t-1" },
      { CODEX_THREAD_ID: "c" },
      { AGENT_ORCHESTRATION_HARNESS: "claude-local" },
      { AGENT_ORCHESTRATION_HARNESS: " ", T3CODE_THREAD_ID: " " },
    ]) {
      const input: HostInput = { cwd: base, assetsPath, env };
      const view = openAssets(input);
      const mine = [
        repos.map((r) => view.repoKey(r)),
        providers.map((p) => {
          try {
            return view.canonicalProvider(p);
          } catch {
            return null;
          }
        }),
      ];
      const harness = openThread(input).harness ?? null;
      assert.deepEqual(
        mine,
        oracle(source, { path: assetsPath, harness, repos, providers }),
        JSON.stringify(env),
      );
    }
  });
}

void test("assets outside the modelled shape defer", () => {
  const assetsPath = join(base, "bad.yaml");
  for (const text of [
    "harnesses: {t3: {}}\n",
    "extra: 1\n",
    "preferences: 1\n",
    "preferences: {plans: {state: github}}\n",
    "preferences: {ledger: {repo_aliases: {a: b, b: a}}}\n",
    "preferences: {ledger: {repo_aliases: {a: b, x/a: c}}}\n",
    "providers: [{id: a}, {id: A}]\n",
    "providers: {id: a}\n",
    "preferences: {board: {state_prefixes: {done: [straße]}}}\n",
    "preferences: {pay_per_use: &x never}\n",
    "followups:\n  - note: !retomar\n",
    "followups:\n  - note: *alias\n",
    "followups:\n  - note: |\n      text\n",
    "followups: [{&a: 1}]\n",
    "followups:\n  - &k: 1\n",
  ]) {
    writeFileSync(assetsPath, text);
    assert.equal(
      accepts(() => openAssets({ cwd: base, assetsPath, env: {} })),
      false,
      text,
    );
  }
});

const QUOTED = `preferences:
  pay_per_use: never
followups:
  - note: "!retomar luego"
    labels: ["!a", '*b', "&c", "|", ">=2", {"!k": '>'}]
    "*key": 'plain'
`;

void test("a quoted scalar that looks like node syntax is a string in both readers", () => {
  const assetsPath = join(base, "quoted.yaml");
  writeFileSync(assetsPath, QUOTED);
  openAssets({ cwd: base, assetsPath, env: {} });
  const parsed = parseYaml(QUOTED);
  const source = `import json,sys
sys.path.insert(0,sys.argv[1])
import orch_assets_yaml as y
d=[]
value=y.parse_assets_yaml(json.load(sys.stdin),diagnostics=d)
print(json.dumps([value,d]))`;
  const plain = (value: unknown): unknown =>
    value instanceof Map
      ? Object.fromEntries([...value].map(([k, v]) => [k, plain(v)]))
      : Array.isArray(value)
        ? value.map(plain)
        : value;
  assert.deepEqual([plain(parsed), []], oracle(source, QUOTED));
});
