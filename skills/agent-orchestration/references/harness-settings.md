# Harness settings

Use current discovery and `scripts/orch --harness <id> <command>` when selecting an overlay explicitly. Set separate IDs when environments with the same automatic ID need different settings.

## Shared pools and scoped settings

- **Aliases**. Keep one canonical `providers[].id` per account. A list in `providers[].aliases` applies globally. A map from harness ID to one alias or a list applies in the named harness. An ID can identify only one pool within a harness. Use the discovery spelling for dispatch. Quotas and approvals use the canonical pool. Without a harness signal, the helper resolves base IDs and global aliases first, then a scoped alias if it identifies one pool across all scopes. Pass `--harness` when the alias identifies different pools in different scopes. Use block-list pool entries beginning with an unquoted `id` so quota updates can preserve the rest of the file.
- **Preferences**. Put scoped settings under `harnesses.<id>.preferences` and keep shared approvals in base preferences. See [the supervision loop](supervision.md#supervision-loop) for tick cadence.
- **Dispatch adapter**. Set `harnesses.<id>.adapters.dispatch` to `t3`, `claude`, `codex`, or `normalized`. The three named harnesses default to their own adapter. Other harnesses default to `normalized`, which accepts the reported `provider`, `model`, `effort`, `service_tier`, and optional `executed_model` keys.

## Discovery capture

- **CLI**. Codex uses `codex debug models` for its local model list. Set `harnesses.<id>.discovery_command` to an argv list such as `[harness-cli, capabilities, --json]` to override capture. Use a trusted local executable on PATH or an absolute path. Return one JSON object with `providers[]`, including each provider's `providerInstanceId`, `canRunChildTask`, and `models`. Local subprocess capture uses POSIX process groups via `/usr/bin/perl`. CLI capture uses a two-second timeout, a 1 MiB output limit, and a five-minute default TTL.
- **Declared**. For a harness that exposes a single provider from one catalog family, put exactly one canonical pool in `harnesses.<id>.providers` and set `harnesses.<id>.discovery_profile` to the catalog family, for example `anthropic`. The profile uses that family's catalog model IDs when no CLI adapter is configured and defaults to a one-hour TTL.
- **Hook**. Register `"/absolute/trusted/skill/scripts/orch" discover --hook` as a `PostToolUse` command for `mcp__<server>__orchestrator_capabilities` with an eight-second timeout. Use the launcher from a trusted installation independent of the current checkout. Codex runs a user hook only after you trust it. Open `/hooks`, review the command, and trust it if you approve it. Call `orchestrator_capabilities` without a search filter, then [use discovery](harnesses.md#capture-discovery) as directed, including `--available` when needed. If capture is rejected, `select` reports the reason for that scope. Hook and file captures default to a one-hour TTL.

## Review requirement

`cross_family_high_risk` accepts `false`, `true`, or `"strict"`. A global `true` requires fresh-context review evidence on high-risk changes; a fresh-context review from the author's family or model satisfies the gate, while implementer runs (including under alternate repo names) and spoofed aliases stay excluded. `select --role reviewer` applies the [reviewer preference order](review.md#reviewer-selection). A repo policy `true` requires a different family when another family is available now (exposed and usable per `probe`) and accepts a same-family fresh-context review otherwise. `"strict"` (global or repo policy) holds whenever discovery exposes another family, even if exhausted. A scoped `true` or `"strict"` requires a different family in its scope. Pass current discovery to `land-check` so it can apply this rule.

Use the `select --role reviewer` action to pick the reviewer and `review-round` to record the evidence. Retain the same discovery input for `report` and `board`.

*Done when*: the chosen harness and discovery are supplied, the account mapping passes `check`, and the review gate returns the applicable requirement.
