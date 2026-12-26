# BridgeCheck

**BridgeCheck** is a zero-dependency Node.js CLI and ES module library for differential testing and controlled client-replay auditing of OpenAPI-to-Model Context Protocol (MCP) adapters.

When an OpenAPI operation is exposed as an MCP tool, the backing HTTP service may execute a write or query accurately while the adapter alters parameter serialization, omits HTTP status codes or response headers, or leaves a client's assertions unable to verify resource identity. BridgeCheck helps developers and researchers:

1. **Compile provenance-bearing Evidence IR obligations** from a supported JSON subset of OpenAPI 3.x (`bridgecheck compile`, with optional `--diagnostics` and `--strict-refs`), check obligation structure and leakage controls (`bridgecheck lint`), and verify source file SHA-256 digests and RFC 6901 pointer resolution (`bridgecheck lint --source <openapi.json>`).
2. **Interpret MCP tool results through versioned typed channels** (`metadata.http.*`, `_meta.http.*`, `structuredContent.http.*`, `structuredContent.httpStatus`, `isError`) without free-text status guessing (`bridgecheck interpret`).
3. **Compare matched direct-HTTP and MCP-adapted workflow traces** with four-valued verdicts (`pass`, `divergent`, `invalid-baseline`, `unresolved`), true `stepId` pairing, cross-operation order checks, per-step Evidence Cards, and CI exit gates (`--fail-on`, `--fail-on-alert`).
4. **Discover client-side resource identity dependencies and oracle gaps** via controlled counterfactual perturbation and repeatability-checked replay (`bridgecheck mine-identity`), supporting both JavaScript replay modules and trusted external commands (`--replay-cmd`, demonstrated with Python 3).
5. **Isolate HTTP metadata requirements** (`status` and `Location`) with a 2x2 replay ablation matrix (`bridgecheck replay-metadata`).
6. **Compile fail-closed guard action plans** from caller-supplied operation preconditions (`bridgecheck guard-plan`) and manage concurrency-bounded, `AbortSignal`-enabled effect read-backs (`ReadbackController`).

## Release v1.0.0

[Repository](https://github.com/device-kunkun/bridgecheck) | [GitHub Release](https://github.com/device-kunkun/bridgecheck/releases/tag/v1.0.0) | [Tagged source](https://github.com/device-kunkun/bridgecheck/tree/v1.0.0) | [CI for the tag](https://github.com/device-kunkun/bridgecheck/actions/workflows/ci.yml?query=branch%3Av1.0.0)

- Download the [software ZIP](https://github.com/device-kunkun/bridgecheck/releases/download/v1.0.0/BridgeCheck-SCP-OSP-software-v1.0.0.zip) and verify it against [SHA-256 checksums](https://github.com/device-kunkun/bridgecheck/releases/download/v1.0.0/SHA256SUMS.txt).
- The [pre-release CI run](https://github.com/device-kunkun/bridgecheck/actions/runs/51948330482) tested Node.js 20, 22 and 24 on Linux, macOS and Windows, including Python replay and npm installation. A separate job built the Docker image and ran the demo offline.
- For the historical v0.3 results in Section 4.2, see the [replication archive](https://github.com/device-kunkun/bridgecheck/releases/download/v1.0.0/BridgeCheck-SCP-replication.zip) and [file index](https://github.com/device-kunkun/bridgecheck/releases/download/v1.0.0/OSP-SECTION-4.2-MAP.md).

## Requirements

- **Node.js >= 20.0.0** (verified on Node.js 22.23.2; zero runtime npm dependencies)
- Optional: **Python 3** (required only for `examples/04-python-replay` and `npm run test:python`)
- Operating systems: Linux, macOS, Windows

## Installation

Extract `BridgeCheck-SCP-OSP-software-v1.0.0.zip` into a fresh directory (e.g., `bridgecheck/`), enter that directory, and run the zero-dependency Node.js test suite:

```bash
cd bridgecheck
npm test
```

If Python 3 is installed, run the combined Node.js + Python replay test suite:

```bash
npm run test:all
```

Optionally install the `bridgecheck` binary locally or globally:

```bash
npm link
bridgecheck --version
```

Or invoke directly without linking:

```bash
node bin/bridgecheck.mjs --help
```

## Quickstart

Run Examples 1–3 end to end:

```bash
npm run demo
```

Or run individual CLI workflows:

```bash
# 1. Compile OpenAPI 3.x obligations and verify source hash + RFC 6901 pointer resolution
node bin/bridgecheck.mjs compile examples/01-openapi-and-compare/openapi.json --out tmp/obligations.json
node bin/bridgecheck.mjs lint tmp/obligations.json --source examples/01-openapi-and-compare/openapi.json

# 2. Compare matched direct-HTTP and MCP-adapted traces (strict CI gate on any non-pass verdict or local alert)
node bin/bridgecheck.mjs compare tmp/obligations.json \
  examples/01-openapi-and-compare/direct-trace.json \
  examples/01-openapi-and-compare/adapted-divergent.json \
  --cards-dir tmp/cards --fail-on divergent,invalid-baseline,unresolved

# 3. Mine tied-ID identity obligations and feed the output directly into compare
node bin/bridgecheck.mjs mine-identity examples/02-identity-ambiguity/observation.json \
  --replay examples/02-identity-ambiguity/client-replay-asserted.mjs \
  --out tmp/mined-identity.json
node bin/bridgecheck.mjs compare tmp/mined-identity.json \
  examples/02-identity-ambiguity/direct-trace.json \
  examples/02-identity-ambiguity/adapted-wrong-return.json --fail-on-alert

# 4. Run a standalone Python 3 replay harness via --replay-cmd
node bin/bridgecheck.mjs mine-identity examples/04-python-replay/observation.json \
  --replay-cmd "python examples/04-python-replay/replay.py" \
  --source-file examples/04-python-replay/replay.py

# 5. Measure which HTTP metadata fields (status, Location) restore client checks
node bin/bridgecheck.mjs replay-metadata examples/03-metadata-ablation/observation.json \
  --replay examples/03-metadata-ablation/client-replay.mjs --repetitions 3

# 6. Compile a fail-closed guard plan from caller-supplied operation preconditions
node bin/bridgecheck.mjs guard-plan tmp/obligations.json \
  examples/01-openapi-and-compare/operation-guard.json
```

## Programmatic API

```js
import {
  compileProviderObligations,
  compileProviderObligationsWithDiagnostics,
  verifyObligationProvenance,
  evaluateWorkflow,
  mineConsumerIdentity,
  ablateHttpMetadata,
  compileGuardPlan,
  ReadbackController,
} from './index.mjs';
```

See [docs/MANUAL.md](docs/MANUAL.md) for full CLI options, programmatic API signatures, supported OpenAPI subset, and compatibility flags (`--strict-inline`, `--strict-frozen`), and [docs/SCHEMAS.md](docs/SCHEMAS.md) for JSON trace and replay-hook formats.

## Docker Build Recipe

Building the image requires access to the `node:22-alpine` base image (unless pre-cached locally) and runs the zero-dependency Node.js test suite (`npm test`). Once built, the container executes `demo` offline:

```bash
docker build -t bridgecheck:1.0.0 .
docker run --rm --network=none bridgecheck:1.0.0 demo
```

## License and Citation

Released under the [MIT License](LICENSE). See [CITATION.cff](CITATION.cff) for citation metadata.
