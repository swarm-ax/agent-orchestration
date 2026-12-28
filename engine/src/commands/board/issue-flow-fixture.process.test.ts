import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

import { parseInstant } from "../../supervision/text.ts";
import { pyJsonLoads, type PyJson } from "../landing/forge/py-json.ts";
import { Deferral } from "../shared/result.ts";

// Differential parity of the port with `orch_issue_flow.py`, loaded through `orch.py`.
const root = new URL("../../../../", import.meta.url).pathname;
const scripts = join(root, "skills/agent-orchestration/scripts");

const DRIVER = `
import importlib.util, json, sys
from datetime import datetime
from types import SimpleNamespace
sys.path.insert(0, sys.argv[1])
spec = importlib.util.spec_from_file_location("orch", sys.argv[1] + "/orch.py")
core = importlib.util.module_from_spec(spec); sys.modules["orch"] = core; spec.loader.exec_module(core)
flow = core._sibling_module("orch_issue_flow")
when = lambda text: datetime.fromisoformat(text)
def run(kind, v):
    if kind == "repository": return flow.repository(core, v)
    if kind == "command": return flow._github_command(v, when("2026-03-01T00:00:00+00:00"))
    if kind == "manual": return flow._manual(v, when("2026-03-01T00:00:00+00:00"))
    if kind == "pages":
        flow.subprocess.run = lambda *a, **k: SimpleNamespace(stdout=v)
        found = flow._fetch("github.com/o/r", None, when("2026-03-01T00:00:00+00:00"), when("2026-03-08T00:00:00+00:00"), 1)
        return None if found is None else list(found)
    if kind == "priority": return flow._priority(core._sibling_module("orch_backlog").issue_fields, v)
    if kind == "summary": return flow._summarize_issue_flow(core, v["issues"], when(v["now"]))
    if kind == "counts": return flow._counts(v["counts"], ", ", total=v["total"])
    a = SimpleNamespace(forge_repo=v.get("forgeRepo"), board_repo=v.get("boardRepo"), repo=None,
                        reconcile=False, forge_adapter=v.get("forgeAdapter"))
    records = {str(i): ({"plain": r["plain"], "span": r.get("span")}, {"repo": r.get("snapshotRepo")})
               for i, r in enumerate(v["records"])}
    options = {"default_repo": v.get("defaultRepo"), "reconcile": v.get("reconcile", False)}
    if kind == "repositories": return sorted(flow._repositories(core, a, records, options))
    options.update(forge_cache_ttl_seconds=v["ttl"], issue_growth_days=v["growth"], forge_timeout_seconds=1)
    return list(flow.board_lines(core, a, records, options, v["assets"], when(v["now"])))
out = []
for kind, value in json.load(sys.stdin.buffer):
    try: out.append([True, run(kind, value)])
    except Exception as error: out.append([False, type(error).__name__])
json.dump(out, sys.stdout)
`;

type Case = [kind: string, value: unknown];
export function python(cases: Case[]): unknown[] {
  const result = spawnSync("python3", ["-I", "-c", DRIVER, scripts], {
    input: JSON.stringify(cases),
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  assert.equal(result.status, 0, result.stderr);
  return (JSON.parse(result.stdout) as [boolean, unknown][]).map(([ok, value], at) => {
    assert.ok(ok, `python raised ${String(value)} for ${JSON.stringify(cases[at])}`);
    return value;
  });
}

export const plain = (value: unknown): unknown =>
  JSON.parse(
    JSON.stringify(value ?? null, (_, item: unknown) =>
      item instanceof Map ? Object.fromEntries(item as Map<string, unknown>) : item,
    ),
  ) as unknown;
export const micros = (text: string): number => parseInstant(text)?.micros ?? assert.fail(text);
export const py = (value: unknown): PyJson => pyJsonLoads(JSON.stringify(value));
export function matches(kind: string, values: unknown[], port: (value: never) => unknown): void {
  const expected = python(values.map((value): Case => [kind, value]));
  values.forEach((value, at) => {
    assert.deepEqual(plain(port(value as never)), expected[at], JSON.stringify(value));
  });
}
export const defers = (run: () => unknown): void => {
  assert.throws(run, Deferral);
};
