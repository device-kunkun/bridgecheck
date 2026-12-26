#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ablateHttpMetadata,
  buildEvidenceCard,
  compileGuardPlan,
  compileProviderObligations,
  compileProviderObligationsWithDiagnostics,
  evaluateWorkflow,
  interpretMcp,
  lintObligation,
  loadReplayHarness,
  mineConsumerIdentity,
  verifyObligationProvenance,
  writeEvidenceCard,
} from '../index.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(__dirname, '..');
const VERSION = '1.0.0';

const VERDICT_EXIT_CODES = Object.freeze({
  divergent: 2,
  'invalid-baseline': 3,
  unresolved: 4,
});
const VALID_FAIL_ON = new Set(Object.keys(VERDICT_EXIT_CODES));

const ALLOWED_FLAGS = Object.freeze({
  compile: new Set(['strictInline', 'strictRefs', 'strictCoverage', 'diagnostics', 'out', 'help']),
  lint: new Set(['source', 'out', 'help']),
  interpret: new Set(['precision', 'out', 'help']),
  compare: new Set(['cards-dir', 'fail-on', 'failOnAlert', 'out', 'help']),
  'mine-identity': new Set([
    'replay',
    'replay-cmd',
    'source-file',
    'repetitions',
    'timeout',
    'strictFrozen',
    'obligations-out',
    'out',
    'help',
  ]),
  'replay-metadata': new Set(['replay', 'replay-cmd', 'step', 'repetitions', 'timeout', 'out', 'help']),
  'guard-plan': new Set(['out', 'help']),
  demo: new Set(['out', 'help']),
});

const HELP = `BridgeCheck v${VERSION} - Differential testing and client-replay auditing for OpenAPI-to-MCP adapters

Usage:
  bridgecheck <command> [arguments] [options]

Commands:
  compile <openapi.json> [--strict-inline] [--strict-refs] [--strict-coverage] [--diagnostics] [--out <file>]
      Compile a supported JSON OpenAPI 3.x subset into provenance-bearing Evidence IR obligations.
      --strict-coverage exits non-zero if any unsupported response key (e.g. 2XX/default) or unresolved ref occurs.

  lint <obligations.json> [--source <openapi.json>] [--out <file>]
      Validate obligation schema, RFC 6901 pointer syntax, rule registries, and leakage controls.
      With --source, additionally verify source SHA-256 hashes and resolve provider JSON Pointers.

  interpret <mcp-result.json> [--precision exact|operational] [--out <file>]
      Interpret an MCP tool result using versioned typed channels without free-text heuristics.

  compare <obligations.json> <direct.json> <adapted.json>
          [--cards-dir <dir>] [--fail-on <verdicts>] [--fail-on-alert] [--out <file>]
      Compare matched direct-HTTP and MCP-adapted workflow traces and emit a four-valued verdict.
      Accepts either an obligation array or a full mine-identity JSON output object.
      --fail-on accepts comma-separated values from: divergent,invalid-baseline,unresolved
      (exit codes: 2=divergent, 3=invalid-baseline, 4=unresolved).
      --fail-on-alert exits with code 2 whenever localAlerts is non-empty.

  mine-identity <observation.json> (--replay <module.mjs> | --replay-cmd <cmd>)
                [--source-file <path>] [--repetitions <n>] [--timeout <ms>]
                [--strict-frozen] [--obligations-out <file>] [--out <file>]
      Perturb candidate creation-response IDs and replay client code to discover lookup and assertion dependencies.

  replay-metadata <observation.json> (--replay <module.mjs> | --replay-cmd <cmd>)
                  [--step <stepKey>] [--repetitions <n>] [--timeout <ms>] [--out <file>]
      Run a 2x2 HTTP metadata ablation (status x Location) against a client replay harness.

  guard-plan <obligations.json> <operation.json> [--out <file>]
      Compile a fail-closed runtime guard plan for an audited operation.

  demo
      Run the built-in self-contained examples end to end.

Options:
  -h, --help      Show this help message
  -v, --version   Show version number
`;

const BOOLEAN_FLAGS = new Map([
  ['--strict-inline', 'strictInline'],
  ['--strict-refs', 'strictRefs'],
  ['--strict-coverage', 'strictCoverage'],
  ['--diagnostics', 'diagnostics'],
  ['--strict-frozen', 'strictFrozen'],
  ['--fail-on-alert', 'failOnAlert'],
]);

function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') flags.help = true;
    else if (arg === '-v' || arg === '--version') flags.version = true;
    else if (BOOLEAN_FLAGS.has(arg)) flags[BOOLEAN_FLAGS.get(arg)] = true;
    else if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) {
        throw new Error(`Flag --${key} requires a value`);
      }
      flags[key] = next;
      i += 1;
    } else if (arg.startsWith('-') && arg.length > 1) {
      throw new Error(`Unknown short flag: ${arg}`);
    } else {
      positionals.push(arg);
    }
  }
  return { positionals, flags };
}

function parsePositiveNumber(raw, fallback, flagName) {
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`${flagName} must be a positive number, got '${raw}'`);
  }
  return value;
}

function parsePositiveInteger(raw, fallback, flagName, minValue = 1) {
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < minValue) {
    throw new Error(`${flagName} must be an integer >= ${minValue}, got '${raw}'`);
  }
  return value;
}

function assertAllowedFlags(command, flags) {
  const allowed = ALLOWED_FLAGS[command];
  if (!allowed) return;
  for (const key of Object.keys(flags)) {
    if (!allowed.has(key)) {
      throw new Error(`Unknown option '--${key}' for command '${command}'`);
    }
  }
}

async function readJson(filePath) {
  const raw = await fs.readFile(path.resolve(filePath), 'utf8');
  return { raw, data: JSON.parse(raw) };
}

async function emitOutput(payload, outFile) {
  const text = `${JSON.stringify(payload, null, 2)}\n`;
  if (outFile) {
    await fs.mkdir(path.dirname(path.resolve(outFile)), { recursive: true });
    await fs.writeFile(path.resolve(outFile), text, 'utf8');
  } else {
    process.stdout.write(text);
  }
}

function unwrapObligations(data) {
  if (Array.isArray(data)) return data;
  if (data && typeof data === 'object') {
    if (Array.isArray(data.obligations)) return data.obligations;
    if (Array.isArray(data.identityObligations)) return data.identityObligations;
  }
  return [data];
}

async function runDemo() {
  const ex1 = path.join(PKG_ROOT, 'examples', '01-openapi-and-compare');
  const ex2 = path.join(PKG_ROOT, 'examples', '02-identity-ambiguity');
  const ex3 = path.join(PKG_ROOT, 'examples', '03-metadata-ablation');

  const { raw: oasRaw, data: oasDoc } = await readJson(path.join(ex1, 'openapi.json'));
  const obligations = compileProviderObligations(oasDoc, oasRaw);
  const { data: directTrace } = await readJson(path.join(ex1, 'direct-trace.json'));
  const { data: passTrace } = await readJson(path.join(ex1, 'adapted-pass.json'));
  const { data: divTrace } = await readJson(path.join(ex1, 'adapted-divergent.json'));
  const { data: guardOp } = await readJson(path.join(ex1, 'operation-guard.json'));

  const passReport = evaluateWorkflow({ obligations, direct: directTrace, adapted: passTrace });
  const divReport = evaluateWorkflow({ obligations, direct: directTrace, adapted: divTrace });
  const guardPlan = compileGuardPlan(obligations, guardOp);

  const { data: idObs } = await readJson(path.join(ex2, 'observation.json'));
  const unassertedHarness = await loadReplayHarness({
    modulePath: path.join(ex2, 'client-replay-unasserted.mjs'),
  });
  const assertedHarness = await loadReplayHarness({
    modulePath: path.join(ex2, 'client-replay-asserted.mjs'),
  });
  const unassertedMining = await mineConsumerIdentity({
    observation: idObs,
    replay: unassertedHarness.replay,
    consumerTestSha256: unassertedHarness.sourceSha256,
  });
  const assertedMining = await mineConsumerIdentity({
    observation: idObs,
    replay: assertedHarness.replay,
    consumerTestSha256: assertedHarness.sourceSha256,
  });

  const { data: idDirect } = await readJson(path.join(ex2, 'direct-trace.json'));
  const { data: idBadAut } = await readJson(path.join(ex2, 'adapted-wrong-return.json'));
  const idComparePass = evaluateWorkflow({
    obligations: assertedMining.identityObligations,
    direct: idDirect,
    adapted: idDirect,
  });
  const idCompareDiv = evaluateWorkflow({
    obligations: assertedMining.identityObligations,
    direct: idDirect,
    adapted: idBadAut,
  });

  const { data: metaObs } = await readJson(path.join(ex3, 'observation.json'));
  const metaHarness = await loadReplayHarness({
    modulePath: path.join(ex3, 'client-replay.mjs'),
  });
  const metaMatrix = await ablateHttpMetadata({
    observation: metaObs,
    replay: metaHarness.replay,
    repetitions: 3,
  });

  return {
    tool: `bridgecheck@${VERSION}`,
    example01_openapi_and_compare: {
      compiledObligations: obligations.length,
      passingAdapterVerdict: passReport.verdict,
      divergentAdapterVerdict: divReport.verdict,
      divergentSummary: divReport.summary,
      divergentLocalAlerts: divReport.localAlerts,
      guardStatus: guardPlan.status,
      guardActions: guardPlan.plan?.actions?.map((a) => a.type) ?? [],
    },
    example02_identity_ambiguity: {
      unassertedClient: {
        status: unassertedMining.status,
        replayCalls: unassertedMining.replayCalls,
        discoveredBindings: unassertedMining.bindings.map((b) => ({
          pointer: b.binding.pointer,
          status: b.status,
          missing: b.missing,
        })),
      },
      assertedClient: {
        status: assertedMining.status,
        replayCalls: assertedMining.replayCalls,
        compiledObligations: assertedMining.identityObligations.length,
        discoveredBindings: assertedMining.bindings.map((b) => ({
          pointer: b.binding.pointer,
          status: b.status,
          uses: b.uses.map((u) => `${u.role}:${u.pointer}`),
        })),
        endToEndComparePassVerdict: idComparePass.verdict,
        endToEndCompareDivergentVerdict: idCompareDiv.verdict,
        endToEndCompareLocalAlerts: idCompareDiv.localAlerts,
      },
    },
    example03_metadata_ablation: metaMatrix,
  };
}

async function main() {
  const { positionals, flags } = parseArgs(process.argv.slice(2));
  if (flags.version) {
    process.stdout.write(`${VERSION}\n`);
    return;
  }
  const [command, ...rest] = positionals;
  if (flags.help || !command) {
    process.stdout.write(HELP);
    return;
  }
  if (!Object.hasOwn(ALLOWED_FLAGS, command)) {
    throw new Error(`Unknown command: ${command}. Run 'bridgecheck --help' for usage.`);
  }
  assertAllowedFlags(command, flags);

  if (command === 'compile') {
    const [specPath] = rest;
    if (!specPath) throw new Error('Usage: bridgecheck compile <openapi.json> [--strict-inline] [--strict-refs] [--strict-coverage] [--diagnostics] [--out <file>]');
    const { raw, data } = await readJson(specPath);
    const compiled = compileProviderObligationsWithDiagnostics(data, raw, {
      strictInline: Boolean(flags.strictInline),
      strictRefs: Boolean(flags.strictRefs),
    });
    if (flags.strictCoverage && compiled.diagnostics.length > 0) {
      await emitOutput(compiled, flags.out);
      throw new Error(`Strict coverage failed with ${compiled.diagnostics.length} compiler diagnostic(s)`);
    }
    await emitOutput(flags.diagnostics ? compiled : compiled.obligations, flags.out);
    return;
  }

  if (command === 'lint') {
    const [oblPath] = rest;
    if (!oblPath) throw new Error('Usage: bridgecheck lint <obligations.json> [--source <openapi.json>]');
    const { data } = await readJson(oblPath);
    const list = unwrapObligations(data);
    let sourceInfo = null;
    if (flags.source) {
      const { raw, data: doc } = await readJson(flags.source);
      sourceInfo = { sourceText: raw, document: doc };
    }
    const results = list.map((item, index) => ({
      index,
      obligationId: item?.obligationId ?? null,
      ...(sourceInfo ? verifyObligationProvenance(item, sourceInfo) : lintObligation(item)),
    }));
    const ok = results.every((r) => r.ok);
    await emitOutput({ ok, verifiedSource: Boolean(sourceInfo), count: results.length, results }, flags.out);
    if (!ok) process.exitCode = 1;
    return;
  }

  if (command === 'interpret') {
    const [resPath] = rest;
    if (!resPath) throw new Error('Usage: bridgecheck interpret <mcp-result.json> [--precision exact|operational]');
    const { data } = await readJson(resPath);
    const precision = flags.precision ?? 'exact';
    const interpreted = interpretMcp(data, precision);
    await emitOutput(interpreted, flags.out);
    return;
  }

  if (command === 'compare') {
    const [oblPath, directPath, adaptedPath] = rest;
    if (!oblPath || !directPath || !adaptedPath) {
      throw new Error(
        'Usage: bridgecheck compare <obligations.json> <direct.json> <adapted.json> [--cards-dir <dir>] [--fail-on <verdicts>] [--fail-on-alert] [--out <file>]',
      );
    }
    let failOnTriggers = null;
    if (typeof flags['fail-on'] === 'string') {
      const values = flags['fail-on'].split(',').map((s) => s.trim()).filter(Boolean);
      if (values.length === 0) throw new Error('--fail-on requires at least one verdict value');
      for (const v of values) {
        if (!VALID_FAIL_ON.has(v)) {
          throw new Error(`Invalid --fail-on value '${v}'. Allowed: divergent, invalid-baseline, unresolved`);
        }
      }
      failOnTriggers = new Set(values);
    }

    const { data: oblData } = await readJson(oblPath);
    const obligations = unwrapObligations(oblData);
    const { data: direct } = await readJson(directPath);
    const { data: adapted } = await readJson(adaptedPath);
    const report = evaluateWorkflow({ obligations, direct, adapted });

    if (flags['cards-dir']) {
      const oblById = new Map(obligations.map((o) => [o.obligationId, o]));
      for (const [checkIndex, check] of report.checks.entries()) {
        const obligation = oblById.get(check.obligationId) ?? {
          obligationId: check.obligationId,
          operationId: check.operationId,
          evidenceClass: 'workflow',
          provenance: { sourceSha256: null },
          extractedFact: { kind: check.ruleId },
          autObservation: { interpreterPolicyId: null },
          comparison: { ruleId: check.ruleId },
        };
        const card = buildEvidenceCard({
          obligation,
          stepId: check.stepId ?? null,
          checkIndex,
          sourceFact: obligation.extractedFact,
          directTrace: direct,
          autTrace: adapted,
          verdict: check.judgment,
          finding: check.finding ?? null,
        });
        await writeEvidenceCard(path.resolve(flags['cards-dir']), card);
      }
    }

    await emitOutput(report, flags.out);

    if (failOnTriggers && failOnTriggers.has(report.verdict)) {
      process.exitCode = VERDICT_EXIT_CODES[report.verdict] ?? 2;
    } else if (flags.failOnAlert && report.localAlerts.length > 0) {
      process.exitCode = 2;
    }
    return;
  }

  if (command === 'mine-identity') {
    const [obsPath] = rest;
    if (!obsPath || (!flags.replay && !flags['replay-cmd'])) {
      throw new Error(
        'Usage: bridgecheck mine-identity <observation.json> (--replay <module.mjs> | --replay-cmd <cmd>) [--source-file <path>] [--repetitions <n>] [--timeout <ms>] [--strict-frozen] [--obligations-out <file>] [--out <file>]',
      );
    }
    const { data: observation } = await readJson(obsPath);
    const timeoutMs = parsePositiveNumber(flags.timeout, 15000, '--timeout');
    const harness = await loadReplayHarness({
      modulePath: flags.replay,
      command: flags['replay-cmd'],
      sourceFile: flags['source-file'],
      timeoutMs,
    });
    const repetitions = parsePositiveInteger(flags.repetitions, 3, '--repetitions', 2);
    const result = await mineConsumerIdentity({
      observation,
      replay: harness.replay,
      consumerTestSha256: harness.sourceSha256,
      repetitions,
      strictFrozen: Boolean(flags.strictFrozen),
    });
    if (flags['obligations-out']) {
      await emitOutput(result.identityObligations, flags['obligations-out']);
    }
    await emitOutput(
      {
        harnessKind: harness.harnessKind,
        harnessSourceSha256: harness.harnessSourceSha256,
        commandSha256: harness.commandSha256,
        ...result,
      },
      flags.out,
    );
    return;
  }

  if (command === 'replay-metadata') {
    const [obsPath] = rest;
    if (!obsPath || (!flags.replay && !flags['replay-cmd'])) {
      throw new Error(
        'Usage: bridgecheck replay-metadata <observation.json> (--replay <module.mjs> | --replay-cmd <cmd>) [--step <key>] [--repetitions <n>] [--timeout <ms>] [--out <file>]',
      );
    }
    const { data: observation } = await readJson(obsPath);
    const timeoutMs = parsePositiveNumber(flags.timeout, 15000, '--timeout');
    const harness = await loadReplayHarness({
      modulePath: flags.replay,
      command: flags['replay-cmd'],
      timeoutMs,
    });
    const repetitions = parsePositiveInteger(flags.repetitions, 3, '--repetitions', 1);
    const targetSteps =
      typeof flags.step === 'string' ? flags.step.split(',').map((s) => s.trim()).filter(Boolean) : null;
    const result = await ablateHttpMetadata({
      observation,
      replay: harness.replay,
      repetitions,
      targetSteps,
    });
    await emitOutput(result, flags.out);
    return;
  }

  if (command === 'guard-plan') {
    const [oblPath, opPath] = rest;
    if (!oblPath || !opPath) {
      throw new Error('Usage: bridgecheck guard-plan <obligations.json> <operation.json> [--out <file>]');
    }
    const { data: oblData } = await readJson(oblPath);
    const obligations = unwrapObligations(oblData);
    const { data: operation } = await readJson(opPath);
    const plan = compileGuardPlan(obligations, operation);
    await emitOutput(plan, flags.out);
    return;
  }

  if (command === 'demo') {
    const result = await runDemo();
    await emitOutput(result, flags.out);
    return;
  }
}

main().catch((error) => {
  process.stderr.write(`Error: ${error.message}\n`);
  process.exitCode = 1;
});
