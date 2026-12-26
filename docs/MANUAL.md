# BridgeCheck User and Developer Manual

## 1. Architecture Overview

BridgeCheck is organized into three layers under `src/`, exposed through a single programmatic entry point (`index.mjs`) and CLI (`bin/bridgecheck.mjs`):

1. **Evidence Layer (`src/evidence/`)**
   - `obligation_ir.mjs`: Canonical ASCII-ordered JSON serialization (`stableJson`), SHA-256 provenance hashing, and deep-frozen Evidence IR obligation records (`makeObligation`).
   - `profile_linter.mjs`: Structural, RFC 6901 pointer-syntax, finite-registry, fact-comparator compatibility, and leakage-control linter (`lintObligation`, `assertLint`), plus `verifyObligationProvenance` which checks source file SHA-256 equality and RFC 6901 JSON Pointer resolution (without re-deriving semantic facts from the target node).
   - `provider_compiler.mjs`: Deterministic compiler (`compileProviderObligations`, `compileProviderObligationsWithDiagnostics`) for a supported JSON subset of OpenAPI 3.x, resolving local `#/...` `$ref` pointers with diagnostics (`--diagnostics`) and optional strict rejection (`--strict-refs`), applying OpenAPI `style`-based default `explode` (`true` only for `form`), and guaranteeing globally unique `obligationId`s.
   - `mcp_interpreter.mjs`: Versioned typed MCP interpreter (`mcp-semantic-v1`) reading BridgeCheck-supported adapter HTTP channels (`metadata.http.*`, `_meta.http.*`, `structuredContent.http.*`, `structuredContent.httpStatus`, `isError`), validating status range `100..599`, setting `branch: null` and `statusConflict: true` when channels disagree, and forbidding free-text status parsing.
   - `identity_rule.mjs`: Strict RFC 6901 `readPointer` (canonical integer array indices only; never JS array properties such as `length`) and identity format validation (`integer`, `positive-integer`, `uuid-v4`, `hex64`, `nonempty-string`).
   - `consumer_identity_miner.mjs`: Counterfactual single-field perturbation and paired-substitution replay miner (`mineConsumerIdentity`, `evaluateMinedConsumerIdentity`) with repeatability checks.
   - `metadata_ablator.mjs`: 2x2 HTTP metadata (`status` x `Location`) ablation runner (`ablateHttpMetadata`) with duplicate-key rejection, fresh per-repetition cloning, `completePassedRuns` (`allChecksPassed`) counted only on runs where every expected check key is observed and passes, plus `incompleteRuns`, `failedRuns`, and optional step scoping (`targetSteps`).
   - `evidence_card.mjs`: Per-check JSON and Markdown evidence cards (`buildEvidenceCard`, `writeEvidenceCard`) keyed uniquely by `(obligationId, stepId, checkIndex)` so repeated calls never overwrite earlier findings.

2. **Execution & Validation Layer (`src/execution/`)**
   - `direct_executor.mjs`: Library-level reference HTTP request encoder (`encodeDirect`) supporting OpenAPI `path`, `header`, `cookie`, and `query` (`form`, `deepObject`, `pipeDelimited`, `spaceDelimited`, `explode`).
   - `identity_flow.mjs`: Trace normalization (`normalizeIdentityObservation`) that always recomputes `pathSegments` from `request.path`/`path` (flagging conflicts with stale `pathSegments`) and flags duplicate identity steps rather than silently overwriting them.
   - `wire_validator.mjs`: Per-obligation comparator (`validateWire`) and multi-call workflow evaluator (`evaluateWorkflow`) enforcing strict cookie-vs-header separation, `//authority` path preservation, true `stepId` pairing, cross-operation order checking on array traces, multi-media-type applicability selection, strict binary input validation for `exact-bytes`, undeclared direct-status detection (`invalid-baseline`), and `typed-status-conflict` propagation.
   - `replay_bridge.mjs`: Loads JS replay modules (`--replay`) or trusted external executables (`--replay-cmd`) with output-contract validation (`steps` array of `{ key: string, passed: boolean }`), timeout enforcement on both modes, and stdout/stderr byte limits. Note: `--replay` and `--replay-cmd` execute user-supplied code and must only be used with trusted harnesses.

3. **Guard Layer (`src/guard/`)**
   - `guard_compiler.mjs`: Declarative fail-closed guard plan generator (`compileGuardPlan`) that checks caller-supplied operation precondition assertions (`guardContext`, `inputSchemaSha256`), incorporates them into `planId`, and reports both `evidenceIds` and `unenforceableObligationIds`. (It generates declarative plans rather than a generic runtime HTTP proxy.)
   - `readback_controller.mjs`: Concurrency-bounded, deduplicated, timeout-guarded `ReadbackController` that registers in-flight keys synchronously before invocation (handling synchronous throws and reentrancy safely), skips queued tasks that already timed out, propagates `AbortSignal`, and holds permits until underlying settlement.

## 2. Supported OpenAPI 3.x Subset

| Feature | Status in v1.0.0 | Notes |
| --- | --- | --- |
| Document encoding | JSON only | Convert YAML to JSON prior to `compile` |
| HTTP methods | `get`, `post`, `put`, `patch`, `delete` | `head`, `options`, `trace` are currently omitted |
| Parameter locations | `query`, `path`, `header`, `cookie` | Dedicated `exact-*` comparators; operation-level overrides path-level `(in, name)` |
| Local `$ref` (`#/...`) | Supported for parameters, requestBodies, responses | Cycle- and missing-ref diagnostics via `--diagnostics`; `--strict-refs` throws; `--strict-inline` skips `$ref` |
| Request bodies | Media type (`exact-media`) and binary `application/octet-stream` (`exact-bytes`) | Selects matching media obligation when multiple media types are declared |
| Responses | Explicit 3-digit numeric codes (`200`, `404`, ...) | `default` and `2XX` keys emit diagnostics and are omitted from compiled status checks |

## 3. CLI CI Gates and Exit Codes

- `bridgecheck compare ... --fail-on divergent,invalid-baseline,unresolved` exits with `2` (`divergent`), `3` (`invalid-baseline`), or `4` (`unresolved`) based on the aggregate workflow verdict. Invalid verdict names fail immediately with exit code `1`.
- `--fail-on-alert` exits with code `2` whenever `localAlerts` is non-empty, even if the aggregate verdict is `unresolved`. When both `--fail-on` and `--fail-on-alert` match, `--fail-on` takes precedence.
- `bridgecheck compile ... --strict-coverage` exits non-zero whenever any unsupported response status key (`2XX`, `default`) or unresolvable `$ref` diagnostic occurs, preventing silent coverage loss in CI.
- `bridgecheck compare` accepts either an obligation array or a full JSON object produced by `bridgecheck mine-identity --out <file>`.

## 4. Compatibility Flags (`--strict-inline`, `--strict-frozen`)

The compatibility flags restore the documented inline-parameter (`--strict-inline`) and identifier-format (`--strict-frozen`, restricting probes to safe integers and UUIDv4) restrictions of the frozen v0.3 prototype configuration. Full behavioral equivalence with the historical research prototype is not claimed without cross-version differential regression.
