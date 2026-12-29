# Test timing and isolation

`pnpm -C engine lint` enforces three blocking `swarmready` error rules from `engine/.oxlintrc.json`: `swarmready/no-short-runtime-timeouts`, `swarmready/no-fixed-listen-ports`, and `swarmready/no-wall-clock-assertions`. All three cover unit `*.test.ts` and `*.process.test.ts` files (and test fixtures for `no-fixed-listen-ports`) and are protected against inline disable directives by `swarmready/no-policy-suppression`.

The remaining `test-timing/*` checks warn in `*.test.ts` files; warnings do not change the exit status. They cover real timers, polling for a file, child processes in unit tests, long fixed sleeps, and skipped, focused, or todo Node tests. The rules recognize named aliases of Node timer and filesystem imports and `node:test` bindings. Dynamic expressions cannot always be resolved statically.

`pnpm -C engine test` runs unit test files concurrently, then runs `*.process.test.ts` files one at a time. Put tests that launch child processes or require real timers in a process-test file. Prefer fake clocks, explicit completion signals, and port `0` where possible. Long fixed sleeps and skipped tests are still reported in the process lane.

For `swarmready/no-short-runtime-timeouts`, an explicit positive Node test timeout below `5000` ms fails by default; configure `minTimeoutMs` in the rule options in `engine/.oxlintrc.json` to change that threshold. For the warning-only `test-timing/no-long-fixed-sleeps` rule, fixed sleeps of `1000` ms or longer warn by default; set `AO_TEST_MAX_FIXED_SLEEP_MS` to a positive number of milliseconds to change that threshold. These settings affect lint checks, not test runner timeouts.

For an intentional finding under the blocking `swarmready/*` timing rules in runtime/perf test lanes (`*.process.test.ts`, `*.integration.test.ts`, `*.e2e.test.ts`, `*.perf.test.ts` — ignored in unit `*.test.ts`), add an inline comment on the line directly above the call using `// timing-exception: <rule> #N <reason>` (with `<rule>` omitting the `swarmready/` prefix, e.g. `no-short-runtime-timeouts` or `no-fixed-listen-ports`, referencing the reviewed issue or request `#N`, and with a non-empty reason) rather than an `exemptions/*.json` fragment. Only `await` or `return` may precede the call on that line (not `void test(...)`).

For an intentional finding under the remaining warning-only `test-timing/*` rules, add one JSON fragment under `engine/tooling/test-timing/exemptions/`. Set `path` to the test path relative to `engine`, `rule` to the rule name without the `test-timing/` prefix, `line` to the finding's line number, and `request` to the reviewed issue or request authorizing it. For example:

```json
{"path":"src/example.test.ts","rule":"no-skipped-node-tests","line":12,"request":"#123"}
```

An invalid or unmatched fragment warns with the next action. Update the line when code moves, or remove the fragment when the finding is gone.
