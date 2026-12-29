# Test timing and isolation

`pnpm -C engine lint` enforces five blocking `swarmready` error rules from `engine/.oxlintrc.json`: `swarmready/no-short-runtime-timeouts`, `swarmready/no-fixed-listen-ports`, `swarmready/no-wall-clock-assertions`, `swarmready/no-skipped-node-tests`, and `swarmready/no-unit-child-processes`. The first four cover `*.test.*` and `*.spec.*` files, including process, integration, e2e and perf variants; `no-fixed-listen-ports` also covers test fixture and helper directories. They are protected against inline disable directives by `swarmready/no-policy-suppression`. The wall-clock rule detects assertions about elapsed time, such as `assert.ok(Date.now() - start < 100)`.

`swarmready/no-unit-child-processes` blocks child process usage in unit tests and fixture helpers. A temporary, exact list of legacy files is exempted in the `overrides` block of `engine/.oxlintrc.json`; FT-4b will remove that block after PR 5b migrates the remaining tests. The config ratchet protects both the rule and the scope of the exceptions.

The remaining `test-timing/*` checks warn in `*.test.ts` files; warnings do not change the exit status. They cover real timers, polling for a file, and long fixed sleeps. The rules recognize named aliases of Node timer and filesystem imports. Dynamic expressions cannot always be resolved statically.

`pnpm -C engine test` runs unit test files concurrently, then runs `*.process.test.ts` files one at a time. Put tests that launch child processes or require real timers in a process-test file. Prefer fake clocks, explicit completion signals, and port `0` where possible. Long fixed sleeps are still reported in the process lane. The blocking skip rule also applies in that lane.

For `swarmready/no-short-runtime-timeouts`, an explicit positive Node test timeout below `5000` ms fails by default; configure `minTimeoutMs` in the rule options in `engine/.oxlintrc.json` to change that threshold. For the warning-only `test-timing/no-long-fixed-sleeps` rule, fixed sleeps of `1000` ms or longer warn by default; set `AO_TEST_MAX_FIXED_SLEEP_MS` to a positive number of milliseconds to change that threshold. These settings affect lint checks, not test runner timeouts.

For an intentional finding under `swarmready/no-short-runtime-timeouts` or `swarmready/no-fixed-listen-ports` in runtime test lanes (`*.process.test.ts`, `*.integration.test.ts`, `*.e2e.test.ts`, or `*.perf.test.ts`, and their `*.spec.ts` equivalents), add an inline comment directly above the call using `// timing-exception: <rule> #N <reason>`. Omit the `swarmready/` prefix, reference a reviewed issue or request with a positive number, and provide a non-empty reason. Only whitespace, `await` or `return` may precede the call on that line; for example, `void test(...)` does not qualify. The marker does not suppress findings in ordinary unit tests.

`swarmready/no-wall-clock-assertions` accepts the same marker only in `*.perf.test.ts` and `*.perf.spec.ts` files. It does not accept the marker in unit, process, integration, or e2e tests.

`swarmready/no-skipped-node-tests` blocks skipped Node tests, while allowing platform and documented capability guards. Use a `// capability: <reason>` comment immediately before a runtime capability guard.
