# Changelog

All notable changes to BridgeCheck are documented in this file.

## [1.0.0] - 2026-12-26

First standalone, third-party-installable software release packaged for the
*Science of Computer Programming* Original Software Publication (OSP) track.

### Added
- Unified zero-dependency CLI (`bridgecheck`) with subcommands:
  `compile`, `lint`, `interpret`, `compare`, `mine-identity`, `replay-metadata`,
  `guard-plan`, and `demo`.
- Public ES module programmatic entry point (`index.mjs`).
- Local JSON Pointer `$ref` resolution in `compileProviderObligations` (e.g.,
  `#/components/parameters/...`, `#/components/requestBodies/...`, and
  `#/components/responses/...`), with dedicated parameter comparators
  (`exact-query-multimap`, `exact-path`, `exact-header`, `exact-cookie`),
  OpenAPI path/operation parameter override handling, and `--strict-inline` to
  restore the inline-only restriction of the frozen v0.3 configuration.
- RFC 6901 JSON Pointer syntax validation in `lintObligation` and optional
  source-hash and pointer-resolution verification via `lint --source <openapi.json>`.
- Multi-call step-instance pairing, undeclared direct-status detection
  (`invalid-baseline`), automatic trace normalization for mined `identity-flow`
  obligations, and CI `--fail-on` exit codes in `compare` / `evaluateWorkflow`.
- Support for 64-character hexadecimal identifiers (`hex64`, e.g., Docker
  network IDs) in `identity_rule.mjs` and `consumer_identity_miner.mjs`, with
  `--strict-frozen` to restore the safe-integer and UUIDv4 restriction of the
  frozen v0.3 configuration.
- Language-agnostic external replay bridge (`--replay-cmd` with optional
  `--source-file` hashing and stdout/timeout guards) plus a standalone Python 3
  replay example (`examples/04-python-replay`).
- Dedicated 2x2 HTTP metadata ablation runner (`metadata_ablator.mjs` /
  `bridgecheck replay-metadata`) with duplicate-key validation, per-repetition
  input isolation, and optional `--step` scoping.
- Strict underlying concurrency bounding and `AbortSignal` propagation in
  `ReadbackController`, plus explicit fail-closed precondition enforcement in
  `compileGuardPlan`.
- GitHub Actions CI matrix workflow (`.github/workflows/ci.yml`), automated
  `node:test` regression suite, user/developer documentation (`docs/`), and a
  minimal `Dockerfile`.

## [0.3.0] - 2026-08-25 (Frozen Study Prototype)

- Internal research prototype (`evidence-compiler-v3`) used for the frozen
  empirical evaluations: Evidence IR, profile linter, inline-only OpenAPI
  provider compiler, versioned MCP semantic interpreter (`mcp-semantic-v1`),
  wire validator, identity-flow validator, consumer identity miner (safe
  integers and UUIDv4), guard plan compiler, and `ReadbackController`.
