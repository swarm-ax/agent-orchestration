// Differential of `select` under conditional and reset-bound emergency approvals: stdout, exit code
// and ledger rows of orch.py and `runSelect` over one initial state.
import assert from "node:assert/strict";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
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

const FABLE = "claude-fable-5-2";
const RUN = pythonRegex(String.raw`\b[0-9a-f]{32}\b`, "g");
const NOW = "2026-11-20T21:00:00+00:00";
const OFFERS = ["--available", `claude:${FABLE},codex:gpt-6-2-sol,claude:claude-sonnet-5-5`];
const task = ["--complexity", "standard", "--risk", "low", "--now", NOW];
const ITEM = ["--ref", "next", "--repo", "orchard", "--run-id", "run-1"];
const WORKER = ["--role", "implementer"];
const REVIEWER = ["--role", "reviewer", "--implementer", "claude-opus-5-5"];
const LADDER = [...OFFERS, "--role", "orchestrator", "--coordination", "1"];
const SELF = [...LADDER, "--now", NOW, "--ref", "orchestrator-self-1", "--run-id", "run-1"];
const OVERRIDE = ["--override", "codex:gpt-6-2-sol@high", "--reason", "trial"];

const forms: Record<string, string[]> = {
  worker: [...OFFERS, ...task],
  reviewer: [...OFFERS, ...REVIEWER, ...task],
  ladder: [...LADDER, ...task],
  "ladder without a task": [...LADDER, "--now", NOW],
  "tracked worker": [...OFFERS, ...WORKER, ...ITEM, ...task],
  "tracked reviewer": [...OFFERS, ...REVIEWER, ...ITEM, ...task],
  "self-selection": SELF,
  override: [...OFFERS, ...WORKER, ...ITEM.slice(0, 2), ...task, ...OVERRIDE],
};

const window = (used: number | string) =>
  `    windows: [{window: 5h, used_percent: ${used}, resets_at: "2026-11-20T23:00:00+00:00", observed_at: "2026-11-20T20:59:00+00:00"}]\n`;
const host = (grants: readonly string[], claude = window(40)): string =>
  `version: 1\nproviders:\n  - id: claude\n    aliases: [cl]\n${claude}  - id: codex\npreferences:\n  approved_emergency:\n${grants.map((one) => `    - ${one}\n`).join("")}`;
const fable = (when: string): string => `{target: ${FABLE}, when: {${when}}}`;
const BOUND = `bound: [{scope: "('claude', None, 18000)", used_percent: 30}]`;

const grants: Record<string, string> = {
  "a met risk": host([fable("risk: [low, medium]")]),
  "an unmet complexity": host([fable("complexity: [hard]")]),
  "a worker's role": host([fable("role: [implementer]")]),
  "the other roles": host([fable("role: [reviewer, orchestrator]")]),
  "no condition": host([fable("")]),
  "enough headroom": host([fable("min_headroom: 60")]),
  "too little headroom": host([fable("min_headroom: 60.5")]),
  "headroom without a reading": host([fable("min_headroom: 5")], ""),
  "a pool's models": host([`{target: "cl:*", when: {role: [orchestrator], risk: [low]}}`]),
  "a pool's models with headroom": host([`{target: "claude:*", when: {min_headroom: 70}}`]),
  "the author's effort": host([`{target: claude-opus-5-5@max, when: {risk: [high]}}`]),
  "a model no offer names": host([`{target: claude-opus-5-5, when: {risk: [high]}}`]),
  "a live date": host([`{target: ${FABLE}, until: "2026-11-21T00:00:00Z", when: {risk: [low]}}`]),
  "a week date": host([`{target: ${FABLE}, until: "2026-W48-1T00:00:00+00:00"}`]),
  "a compact date": host([`{target: ${FABLE}, until: "20261121T000000+0000"}`]),
  "a bound reset": host([`{target: "claude:*", until: next-reset, ${BOUND}}`]),
  "a bound reset past its backstop": host([
    `{target: "claude:*", until: next-reset, ${BOUND}, backstop: "2026-11-20T20:00:00Z"}`,
  ]),
  "more notes than are shown": host(
    ["trivial", "standard", "hard", "frontier"].flatMap((complexity) =>
      ["low", "medium", "high"].map((risk) =>
        fable(
          `complexity: [${complexity}], risk: [${risk}], role: [implementer], min_headroom: 99`,
        ),
      ),
    ),
  ),
};

/** `taken`, with the generated run ID of an override masked. */
function answered(b: Box, start: string, run: Omit<Answer, "rows">): unknown {
  return JSON.parse(JSON.stringify(taken(b, start, run)).replace(RUN, "<run>"));
}

function answers(b: Box, start: string, args: string[]): unknown {
  const oracle = pythonSelect(b, args);
  const { status: exit, stdout, stderr } = oracle;
  return answered(b, start, { exit, stdout, stderr });
}

for (const [grant, assets] of Object.entries(grants))
  for (const [form, args] of Object.entries(forms))
    void test(`select grants: ${grant}, ${form}`, () => {
      fixture((b) => {
        writeFileSync(b.env.assetsPath, assets);
        const start = readFileSync(b.ledger, "utf8");
        const python = answers(b, start, args);
        const native = runSelect(args, b.env);
        assert.equal(native.kind, "handled", JSON.stringify([native, python]));
        const { exitCode: exit, stdout, stderr } = native;
        assert.deepEqual(answered(b, start, { exit, stdout, stderr }), python);
      });
    });

// No offer meets the tier: the stop prints the grants that do not apply, as a dispatch does.
for (const [grant, assets] of Object.entries(grants))
  for (const form of ["worker", "ladder", "ladder without a task"])
    for (const pairs of [`claude:${FABLE}`, `claude:${FABLE},claude:claude-haiku-5-5`])
      void test(`select grants: ${grant}, ${form} offered ${pairs}`, () => {
        fixture((b) => {
          writeFileSync(b.env.assetsPath, assets);
          const start = readFileSync(b.ledger, "utf8");
          const args = (forms[form] ?? []).map((arg) => (arg === OFFERS[1] ? pairs : arg));
          const python = answers(b, start, args);
          const native = runSelect(args, b.env);
          assert.equal(native.kind, "handled", JSON.stringify([native, python]));
          const { exitCode: exit, stdout, stderr } = native;
          assert.deepEqual(answered(b, start, { exit, stdout, stderr }), python);
        });
      });

for (const [grant, effort] of [
  ["an unmet complexity", "low"],
  ["a met risk", "low"],
  ["a pool's models", "low"],
] as const)
  void test(`select grants: ${grant}, an override refused at ${effort}`, () => {
    fixture((b) => {
      writeFileSync(b.env.assetsPath, grants[grant] ?? "");
      const start = readFileSync(b.ledger, "utf8");
      const args = (forms.override ?? []).map((arg) =>
        arg === "standard" ? "hard" : arg.replace("@high", `@${effort}`),
      );
      const native = runSelect(args, b.env);
      assert.ok(native.kind === "defer", JSON.stringify(native));
      assert.equal(native.reason, "override refusal under a grant needs Python");
      assert.equal(readFileSync(b.ledger, "utf8"), start);
      assert.equal(pythonSelect(b, args).status, 1);
    });
  });

// The retry reads the grants again, so a row that lands before the lock is answered natively.
for (const form of ["tracked worker", "tracked reviewer", "self-selection", "override"])
  void test(`select grants race: ${form}`, () => {
    fixture((b) => {
      const args = forms[form] ?? [];
      writeFileSync(b.env.assetsPath, grants["more notes than are shown"] ?? "");
      const start = readFileSync(b.ledger, "utf8");
      const cooldown = {
        event: "capacity",
        provider: "codex",
        model: form === "override" ? "gpt-9" : "gpt-6-2-sol",
        ts: "2026-11-20T20:59:00+00:00",
        until: "2026-11-20T21:30:00+00:00",
      };
      const landing = JSON.stringify(cooldown) + "\n";
      const attempts: number[] = [];
      const beforeLock = (attempt: number) => {
        attempts.push(attempt);
        if (attempt === 0) appendFileSync(b.ledger, landing);
      };
      const native = runSelect(args, { ...b.env, selectHooks: { beforeLock } });
      assert.equal(native.kind, "handled", JSON.stringify(native));
      assert.deepEqual(attempts, [0, 1]);
      const { exitCode: exit, stdout, stderr } = native;
      const answer = answered(b, start + landing, { exit, stdout, stderr });
      assert.deepEqual(answer, answers(b, start + landing, args));
    });
  });
