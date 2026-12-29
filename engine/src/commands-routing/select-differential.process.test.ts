import assert from "node:assert/strict";
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import {
  fixture,
  pythonSelect,
  provenRound,
  jsonLine,
  taken,
  type Box,
} from "../../tooling/parity/select-journal-fixture.ts";
import { tryLoadAssetsMap } from "../host/discovery-guard.ts";
import { readDiscoveryCache, writeDiscoveryCache, buildDiscoveryCache } from "../host/discovery.ts";
import { resetWrite, writeGuard } from "../slice-router/wrote.ts";
import { loadSelectHost, runSelect } from "./entry.ts";
import { reviewerItemC6 } from "./select-c6.ts";

const pull = "github.com/acme/orchard#7";
const author = "claude-opus-5-5";
const sibling = "claude:claude-sonnet-5-5";
const cross = "codex:gpt-6-2-sol";
const review = [
  "--role",
  "reviewer",
  "--implementer",
  author,
  "--complexity",
  "standard",
  "--risk",
  "low",
  "--ref",
  pull,
  "--run-id",
  "turn-1",
  "--available",
];

function silent(b: Box, args: string[], before: string) {
  assert.equal(readFileSync(b.ledger, "utf8"), before);
  assert.equal(writeGuard(["select", ...args]), undefined);
}
function compare(
  b: Box,
  args: string[],
  expected: "dispatch" | "cap" | "defer" | "c6",
  offer = cross,
  omitted = "codex",
  unsupported = false,
) {
  const before = readFileSync(b.ledger, "utf8");
  resetWrite();
  const n = runSelect(args, b.env);
  if (unsupported || expected !== "dispatch") silent(b, args, before);
  const native =
    n.kind === "handled"
      ? taken(b, before, { exit: n.exitCode, stdout: n.stdout, stderr: n.stderr })
      : undefined;
  // Omitted discovery is supplied to Python by the bridge.
  const p = pythonSelect(
    b,
    args.includes("--available")
      ? args
      : [...args, "--available", "claude:" + author + "," + sibling + "," + cross],
  );
  if (unsupported) {
    assert.deepEqual(n, { kind: "defer", reason: "the assets file needs the full check" });
    assert.equal(p.status, expected === "dispatch" ? 0 : 3, p.stdout + p.stderr);
    assert.ok(
      p.stdout.includes(
        expected === "dispatch" ? "action: dispatch " : "action: run orch.py review-round --cap ",
      ),
      p.stdout,
    );
    if (expected !== "dispatch")
      assert.equal(
        p.stdout.includes("report it to the user"),
        readFileSync(b.env.assetsPath, "utf8").includes("on_cap: ask"),
      );
    return;
  }
  if (expected === "cap" || expected === "defer") {
    assert.equal(p.status, 3, p.stdout + p.stderr);
    assert.ok(p.stdout.includes("action: run orch.py review-round --cap "), p.stdout);
    if (expected === "defer") {
      assert.deepEqual(n, { kind: "defer", reason: "plan item review hold or advisory" });
    } else
      assert.deepEqual(n, { kind: "handled", exitCode: 3, stdout: p.stdout, stderr: p.stderr });
    return;
  }
  assert.equal(p.status, 0, p.stdout + p.stderr);
  assert.ok(p.stdout.includes("action: dispatch "), p.stdout);
  assert.ok(p.stdout.includes(offer.replace(":", "/")), p.stdout);
  assert.equal(n.kind, "handled", JSON.stringify(n));
  if (expected === "c6") {
    assert.ok(
      p.stdout.includes("action: dispatch reviewer " + offer.replace(":", "/") + " @ "),
      p.stdout,
    );
    assert.ok(p.stdout.includes("use a fresh review context"), p.stdout);
    assert.equal(p.stdout.includes("bind its run"), args.includes("--run-id"));
    assert.equal(
      p.stdout.includes("same-model, fresh context"),
      offer.endsWith(args[args.indexOf("--implementer") + 1] ?? ""),
    );
    assert.deepEqual(n, {
      kind: "handled",
      exitCode: 1,
      stderr: "",
      stdout:
        `error: partial --available forces same-family review while fresh t3 discovery has runnable cross-family pool(s): ${omitted}\n` +
        `action: rerun select without --available to use full t3 discovery (or include ${omitted} in --available, or pass --exclude-provider <id> to narrow)\n`,
    });
  } else {
    const fresh = taken(b, before, { exit: p.status, stdout: p.stdout, stderr: p.stderr });
    const records = args.includes("--implementer") || args.includes("--run-id");
    assert.equal(fresh.rows.length, records ? 1 : 0);
    assert.deepEqual(native, fresh);
  }
}
const floor = [...review.slice(0, -3), "--available"];
const forms = {
  receipt: review,
  floor,
  implicitReceipt: review.slice(2),
  implicitFloor: floor.slice(2),
};
for (const offer of [sibling, "claude:" + author])
  for (const file of [false, true])
    for (const [form, args] of Object.entries(forms))
      await test(`C6 ${offer} ${file ? "file" : "inline"} ${form}`, () =>
        fixture((b) => {
          if (file) writeFileSync(join(b.work, "offers"), offer);
          compare(b, [...args, file ? "@offers" : offer], "c6", offer);
        }));

await test("C6 with the other family as author", () =>
  fixture((b) => {
    compare(
      b,
      [...review.map((x) => (x === author ? "gpt-6-2-sol" : x)), cross],
      "c6",
      cross,
      "claude",
    );
  }));
await test("no item, no C6", () =>
  fixture((b) => {
    const args = [...review.slice(0, 8), "--available", sibling];
    const n = runSelect(args, b.env);
    const p = pythonSelect(b, args);
    assert.deepEqual(n, { kind: "handled", exitCode: 0, stdout: p.stdout, stderr: p.stderr });
    assert.equal(readFileSync(b.ledger, "utf8"), "");
    assert.equal(p.status, 0, p.stdout + p.stderr);
    assert.ok(p.stdout.includes("action: dispatch reviewer claude/claude-sonnet-5-5 @ "), p.stdout);
  }));
for (const [name, args] of Object.entries(forms))
  await test("excluded cross-family offer still counts for reviewer advice " + name, () =>
    fixture((b) => {
      writeFileSync(join(b.work, "offers"), sibling + "," + cross);
      compare(
        b,
        [...args, "@offers", "--exclude-provider=codex", "--exclude-provider", "other"],
        "dispatch",
        sibling,
      );
    }),
  );
await test("cache preserves discovery for reviewer advice after exclusion", () =>
  fixture((b) =>
    compare(b, [...review.slice(0, -1), "--exclude-provider=codex"], "dispatch", sibling),
  ));
await test("unrelated exclusions preserve the C6 hold", () =>
  fixture((b) => compare(b, [...review, sibling, "--exclude-provider=other"], "c6", sibling)));
await test("C6 holds for an unrelated Unicode exclusion", () =>
  fixture((b) => compare(b, [...review, sibling, "--exclude-provider", "café"], "c6", sibling)));
await test("C6 holds for a Unicode cache provider without configured pools", () =>
  fixture((b, path) => {
    const cached = readDiscoveryCache(path);
    assert.ok(cached);
    writeFileSync(b.env.assetsPath, "version: 1\nproviders: []\n");
    writeDiscoveryCache(
      path,
      buildDiscoveryCache({
        harness: "t3",
        source: "file",
        providers: cached.providers.map((p) => (p.id === "codex" ? { ...p, id: "café" } : p)),
        assets: tryLoadAssetsMap(b.env.env, b.work, b.env.assetsPath),
        now: new Date(),
      }),
    );
    compare(b, [...review, sibling], "c6", sibling, "café");
  }));
await test("cap before partial exclusion and C6", () =>
  fixture(
    (b) => compare(b, [...review, sibling + "," + cross, "--exclude-provider=codex"], "cap"),
    true,
  ));
const otherModels = new Map<string, string[]>([
  ["same family", [author]],
  ["unknown", ["unknown"]],
  ["unrated", ["gpt-6-2-astra"]],
  ["emergency", ["gpt-6-3-astra"]],
  ["below floor", ["gpt-oss-120b"]],
  ["coordinator", ["gemini-pro-orchestrator-neon"]],
  ["empty", []],
  ["one avoided model", ["gpt-6-2-sol", "gpt-6-1-terra"]],
]);
for (const edge of [
  "cross offered",
  "stale",
  "manual",
  "disabled",
  "same family",
  "unknown",
  "unrated",
  "emergency",
  "below floor",
  "coordinator",
  "empty",
  "multiple",
  "avoid",
  "avoided model",
  "one avoided model",
  "exhausted",
  "explicitly unavailable",
]) {
  await test("C6 boundary: " + edge, () =>
    fixture((b, path) => {
      const cached = readDiscoveryCache(path);
      assert.ok(cached);
      const other = cached.providers.find((p) => p.id === "codex");
      assert.ok(other);
      other.models = otherModels.get(edge) ?? other.models;
      let offer = sibling;
      if (edge === "cross offered") offer += "," + cross;
      if (edge === "disabled") other.canRunChildTask = false;
      if (edge === "multiple") cached.providers.push({ ...other, id: "other" });
      if (edge.endsWith("avoided model"))
        appendFileSync(b.env.assetsPath, "preferences:\n  models:\n    avoid: [gpt-6-2-sol]\n");
      if (edge === "avoid" || edge === "exhausted") {
        const config = edge === "avoid" ? "policy: avoid" : "status: exhausted";
        const assets = b.env.assetsPath;
        writeFileSync(
          assets,
          readFileSync(assets, "utf8").replace("codex\n    status: ok", "codex\n    " + config),
        );
      }
      if (edge === "explicitly unavailable") {
        writeFileSync(
          join(b.work, "offers"),
          JSON.stringify({
            providers: [
              {
                providerInstanceId: "claude",
                canRunChildTask: true,
                models: ["claude-sonnet-5-5"],
              },
              { providerInstanceId: "codex", canRunChildTask: false, models: ["gpt-6-2-sol"] },
            ],
          }),
        );
        offer = "@offers";
      }
      writeDiscoveryCache(
        path,
        buildDiscoveryCache({
          harness: "t3",
          source: edge === "manual" ? "manual" : "file",
          providers: cached.providers,
          assets: tryLoadAssetsMap(b.env.env, b.work, b.env.assetsPath),
          now: edge === "stale" ? new Date(0) : new Date(),
        }),
      );
      compare(
        b,
        [...review, offer],
        edge === "multiple" || edge === "one avoided model" ? "c6" : "dispatch",
        edge === "cross offered" ? cross : sibling,
        edge === "multiple" ? "codex, other" : "codex",
      );
    }),
  );
}
const plan = `# Garden

## Current state

### Items

| ID | Item | State | PR / issue | Needs owner | Threads | Note | After | Updated |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| seed | Seed | pending | | no | | | | |
`;
const implement = [
  "--complexity",
  "standard",
  "--risk",
  "low",
  "--plan",
  "garden",
  "--role",
  "implementer",
  "--ref",
  "seed",
  "--available",
  cross,
];
for (const role of ["reviewer", "implementer"])
  for (const policy of ["ask", "close-and-redesign", "default"])
    for (const count of [1, 2, 3])
      await test(`cap ${role} ${policy} ${count}/2`, () =>
        fixture((b) => {
          const impl = role === "implementer";
          if (impl) writeFileSync(join(b.root, "home/plans/garden.md"), plan);
          appendFileSync(join(b.work, "AGENTS.md"), `- Review-options: {"max_rounds":2}\n`);
          if (policy !== "default")
            appendFileSync(b.env.assetsPath, `preferences:\n  review:\n    on_cap: ${policy}\n`);
          const identity = impl
            ? {
                ref: "seed",
                ref_identity: { version: 1, kind: "local", namespace: "orchard", local_id: "seed" },
              }
            : {};
          for (let i = 0; i < count; i++)
            appendFileSync(b.ledger, jsonLine(provenRound(i, 7, undefined, identity)));
          compare(
            b,
            impl ? implement : [...review, cross],
            count < 2 ? "dispatch" : impl ? "defer" : "cap",
            cross,
            "codex",
            policy !== "default",
          );
        }));
for (const counting of ["patch", "review"])
  await test("two reviews of one patch: " + counting, () =>
    fixture((b) => {
      appendFileSync(join(b.work, "AGENTS.md"), `- Review-options: {"max_rounds":2}\n`);
      if (counting === "review")
        appendFileSync(b.env.assetsPath, "preferences:\n  review:\n    round_counting: review\n");
      for (const i of [0, 1])
        appendFileSync(
          b.ledger,
          jsonLine(provenRound(i, 7, undefined, { patch_id: "a".repeat(40) })),
        );
      compare(
        b,
        [...review, cross],
        counting === "patch" ? "dispatch" : "cap",
        cross,
        "codex",
        counting === "review",
      );
    }),
  );
for (const saved of [true, false])
  await test("final-review binds only if saved for this PR: " + saved, () =>
    fixture((b) => {
      const { ref, ref_identity } = provenRound(0, saved ? 7 : 8);
      appendFileSync(
        b.ledger,
        jsonLine({
          event: "review-cap",
          repo: "orchard",
          ref,
          ref_identity,
          decision: "final-review",
        }),
      );
      compare(b, [...review, cross], saved ? "cap" : "dispatch");
    }),
  );
await test("cap precedes C6", () => fixture((b) => compare(b, [...review, sibling], "cap"), true));
for (const [role, args] of [
  ["implementer", implement],
  [
    "orchestrator",
    [
      "--role",
      "orchestrator",
      "--coordination",
      "1",
      "--available",
      "claude:" + author + "," + cross,
    ],
  ],
] as const)
  await test(role + " selection takes no reviews lock and records no receipt", () =>
    fixture((b) => {
      if (role === "orchestrator") rmSync(b.ledger);
      else writeFileSync(join(b.root, "home/plans/garden.md"), plan);
      let calls = 0;
      const count = () => {
        calls++;
      };
      const n = runSelect(args, { ...b.env, selectHooks: { beforeLock: count, onReload: count } });
      assert.equal(calls, 0);
      if (role === "orchestrator") assert.equal(existsSync(b.ledger), false);
      else silent(b, [...args], "");
      const p = pythonSelect(b, [...args]);
      assert.equal(p.status, 0, p.stdout + p.stderr);
      assert.deepEqual(n, { kind: "handled", exitCode: 0, stdout: p.stdout, stderr: p.stderr });
    }),
  );

type C6Case = {
  id?: string;
  until?: string;
  reset?: string;
  other?: "before" | "after";
  same?: boolean;
  disabled?: boolean;
  exclude?: boolean;
  outcome: "c6" | "dispatch" | "uncertain";
};
const decisions: Record<string, C6Case> = {
  ordinary: { outcome: "c6" },
  unicode: { id: "café", outcome: "c6" },
  "no end": { until: "soon", outcome: "dispatch" },
  "nonexistent date": { until: "2099-02-30", outcome: "dispatch" },
  "empty end": { until: "", outcome: "dispatch" },
  "reset after empty end": { until: "", reset: "2099-01-01T00:00:00+00:00", outcome: "dispatch" },
  "past reset after empty end": { until: "", reset: "2020-01-01T00:00:00+00:00", outcome: "c6" },
  "compact positive": { until: "2020-01-01T00:00:00+0000", outcome: "c6" },
  "compact negative": { until: "2099-01-01T00:00:00-0430", outcome: "dispatch" },
  "bad timestamp with proof": { until: "2020-01-01T00:00:00+2460", other: "after", outcome: "c6" },
  "invalid offset keeps the pool exhausted": {
    until: "2020-01-01T00:00:00+2460",
    outcome: "dispatch",
  },
  "unreadable before proof": { id: "ſ", other: "after", outcome: "c6" },
  "unreadable after proof": { id: "İ", other: "before", outcome: "c6" },
  "unreadable excluded": { id: "ſ", exclude: true, outcome: "dispatch" },
  "unreadable disabled": { id: "ſ", disabled: true, outcome: "dispatch" },
  "unreadable same family": { id: "ſ", same: true, outcome: "dispatch" },
  "readable same family": { id: "café", same: true, outcome: "dispatch" },
};
for (const id of ["İ", "ı", "ſ", "K"]) decisions["ambiguous " + id] = { id, outcome: "uncertain" };

for (const [name, spec] of Object.entries(decisions))
  await test("C6 decision for " + name, () =>
    fixture((b, path) => {
      const cached = readDiscoveryCache(path);
      assert.ok(cached);
      if (spec.until !== undefined)
        writeFileSync(
          b.env.assetsPath,
          readFileSync(b.env.assetsPath, "utf8").replace(
            "codex\n    status: ok",
            'codex\n    status: exhausted\n    exhausted_until: "' + spec.until + '"',
          ),
        );
      if (spec.reset !== undefined)
        appendFileSync(b.env.assetsPath, '    resets_at: "' + spec.reset + '"\n');
      const pool = cached.providers.find((p) => p.id === "codex");
      assert.ok(pool);
      const other = { ...pool, id: "other" };
      pool.id = spec.id ?? pool.id;
      if (spec.same === true) pool.models = [author];
      if (spec.disabled === true) pool.canRunChildTask = false;
      if (spec.other === "before") cached.providers.unshift(other);
      if (spec.other === "after") cached.providers.push(other);
      writeDiscoveryCache(
        path,
        buildDiscoveryCache({
          harness: "t3",
          source: "file",
          providers: cached.providers,
          assets: tryLoadAssetsMap(b.env.env, b.work, b.env.assetsPath),
        }),
      );
      const args = [...review, sibling];
      if (spec.exclude === true) args.push("--exclude-provider", pool.id);
      let locks = 0;
      b.env.selectHooks = {
        beforeLock: () => {
          locks++;
        },
      };
      if (spec.outcome === "uncertain") {
        const result = runSelect(args, b.env);
        assert.equal(result.kind, "handled");
        assert.equal(result.exitCode, 1);
        assert.equal(result.stderr, "");
        assert.ok(
          result.stdout.startsWith("error: cannot verify") && result.stdout.includes(pool.id),
        );
        const field = spec.until === undefined ? "id" : "exhausted_until";
        assert.ok(result.stdout.split("\n")[0]?.includes("(" + field + ")") === true);
        assert.ok(result.stdout.includes("\naction: rerun select without --available"));
        silent(b, args, "");
        const fallback = pythonSelect(b, args);
        assert.equal(fallback.status, 0);
        assert.ok(fallback.stdout.includes("use a fresh review context"));
      } else compare(b, args, spec.outcome, sibling, spec.other ? "other" : pool.id);
      if (spec.outcome !== "dispatch") assert.equal(locks, 0);
    }),
  );

for (const run of [[], ["--run-id", "cached-turn"]])
  await test("repository implementer with cached discovery " + (run[1] ?? "unbound"), () =>
    fixture((b) => {
      const args = ["--role", "implementer", "--repo", "orchard", ...review.slice(4, 10), ...run];
      compare(b, args, "dispatch");
    }),
  );

await test("select records a local item from a checkout with no Repo-name or origin", () =>
  fixture((b) => {
    rmSync(join(b.work, "AGENTS.md"));
    const config = join(b.work, ".git/config");
    writeFileSync(config, readFileSync(config, "utf8").split('[remote "origin"]')[0] ?? "");
    const args = review.map((value) => (value === pull ? "item-1" : value));
    compare(b, [...args, cross], "dispatch");
  }));

await test("C6 holds on an unexpected discovery read failure", () =>
  fixture((b, path) => {
    const cache = readDiscoveryCache(path);
    assert.ok(cache);
    const host = loadSelectHost(b.env);
    Object.defineProperty(cache, "providers", {
      get() {
        throw new Error("unavailable");
      },
    });
    const lines = reviewerItemC6(
      { freshCache: cache, harness: "t3", excludeProviders: [] },
      host,
      {
        implementer: author,
        complexity: "standard",
        risk: "low",
        available: [sibling],
      },
      {},
    );
    assert.equal(lines?.[0]?.startsWith("error: cannot verify"), true);
    assert.equal(lines[1]?.startsWith("action: rerun select without --available"), true);
    silent(b, [...review, sibling], "");
  }));

for (const first of [true, false])
  await test("C6 proof in another group, unreadable model first=" + String(first), () =>
    fixture((b, path) => {
      const cached = readDiscoveryCache(path);
      assert.ok(cached);
      const pool = cached.providers.find((p) => p.id === "codex");
      assert.ok(pool);
      pool.models = ["gpt-6-2-sol", "gpt-6-1-terra"];
      if (!first) pool.models.reverse();
      appendFileSync(
        b.env.assetsPath,
        `    groups:
      - name: g1
        models: [gpt-6-2-sol]
        status: exhausted
        exhausted_until: "2020-01-01T00:00:00+2460"
      - name: g2
        models: [gpt-6-1-terra]
        status: ok
`,
      );
      writeDiscoveryCache(
        path,
        buildDiscoveryCache({
          harness: "t3",
          source: "file",
          providers: cached.providers,
          assets: tryLoadAssetsMap(b.env.env, b.work, b.env.assetsPath),
        }),
      );
      compare(b, [...review, sibling], "c6", sibling);
    }),
  );

await test("a reserve reviewer defers before C6 can refuse Python's dispatch", () =>
  fixture((b) => {
    writeFileSync(
      b.env.assetsPath,
      "version: 1\nproviders:\n  - {id: claude, policy: preserve}\n  - {id: codex}\n",
    );
    const args = [...review, sibling];
    const before = readFileSync(b.ledger, "utf8");
    resetWrite();
    assert.deepEqual(runSelect(args, b.env), { kind: "defer", reason: "a reserve pick" });
    silent(b, args, before);
    const oracle = pythonSelect(b, args);
    assert.equal(oracle.status, 0, oracle.stdout + oracle.stderr);
    assert.ok(oracle.stdout.includes("action: dispatch reviewer"), oracle.stdout);
  }));
