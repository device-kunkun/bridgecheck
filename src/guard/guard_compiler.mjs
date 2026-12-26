import { sha256, stableJson } from '../evidence/obligation_ir.mjs';

const ENFORCEABLE = new Map([
  ['parameter-serialization', [{ type: 'rewrite_request_from_compiled_serialization' }]],
  ['request-media', [{ type: 'preserve_request_media' }]],
  ['request-body', [{ type: 'preserve_request_bytes' }]],
  ['declared-status', [{ type: 'capture_upstream_status' }, { type: 'preserve_outcome_class' }]],
  ['response-media', [{ type: 'preserve_response_media' }]],
  ['external-effect', [{ type: 'effect_readback', timeoutMs: 1000 }]],
]);

function asciiCompare(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function classifyGuardCompilability(obligation, context = {}) {
  if (!obligation?.obligationId || !obligation?.operationId) return 'unsupported-for-guard';
  if (!ENFORCEABLE.has(obligation.extractedFact.kind)) return 'detectable-but-not-enforceable';
  if (context.uniqueFingerprint !== true || context.argumentsSchemaValid !== true) {
    return 'unsupported-for-guard';
  }
  if (obligation.extractedFact.kind === 'external-effect' && context.deterministicReadback !== true) {
    return 'detectable-but-not-enforceable';
  }
  return 'detectable-and-enforceable';
}

export function compileGuardPlan(obligations, operation) {
  if (!operation?.operationId) {
    return { status: 'unsupported-for-guard', reason: 'missing-operation-id' };
  }
  const selected = obligations.filter((obligation) => obligation.operationId === operation.operationId);
  if (!selected.length) {
    return { status: 'unsupported-for-guard', reason: 'no-audited-obligations' };
  }
  if (!/^[a-f0-9]{64}$/.test(operation.inputSchemaSha256 ?? '')) {
    return { status: 'unsupported-for-guard', reason: 'missing-input-schema-sha256' };
  }
  const guardContext = operation.guardContext ?? {};
  const classifications = selected.map((obligation) =>
    classifyGuardCompilability(obligation, guardContext),
  );
  if (!classifications.includes('detectable-and-enforceable')) {
    return {
      status: classifications.includes('detectable-but-not-enforceable')
        ? 'detectable-but-not-enforceable'
        : 'unsupported-for-guard',
      reason: 'no-enforceable-obligation',
    };
  }
  const enforceable = selected.filter(
    (_obligation, index) => classifications[index] === 'detectable-and-enforceable',
  );
  const unenforceable = selected
    .filter((_obligation, index) => classifications[index] !== 'detectable-and-enforceable')
    .map((o) => o.obligationId)
    .sort(asciiCompare);

  const actions = dedupe(
    enforceable.flatMap((obligation) =>
      ENFORCEABLE.get(obligation.extractedFact.kind).map((action) => ({
        ...action,
        evidenceIds: [obligation.obligationId],
      })),
    ),
  );

  const toolName = operation.toolName ?? operation.operationId;
  const evidenceIds = enforceable.map((obligation) => obligation.obligationId).sort(asciiCompare);

  return {
    status: 'detectable-and-enforceable',
    plan: {
      planId: `guard-${sha256(
        stableJson({
          operation: operation.operationId,
          toolName,
          inputSchemaSha256: operation.inputSchemaSha256,
          guardContext,
          evidence: evidenceIds,
        }),
      ).slice(0, 16)}`,
      operationFingerprint: {
        operationId: operation.operationId,
        inputSchemaSha256: operation.inputSchemaSha256,
        toolName,
      },
      evidenceIds,
      unenforceableObligationIds: unenforceable,
      preconditions: [{ ruleId: 'argument_schema_valid' }, { ruleId: 'operation_fingerprint_unique' }],
      actions,
      postcondition: { ruleId: 'reported_outcome_consistent_with_observed_state_or_effect' },
      failurePolicy: 'fail-closed',
      compilerVersion: '1.0.0',
    },
  };
}

function dedupe(actions) {
  const merged = new Map();
  for (const action of actions) {
    const key = `${action.type}:${action.timeoutMs ?? ''}`;
    const old = merged.get(key);
    merged.set(
      key,
      old
        ? { ...old, evidenceIds: [...new Set([...old.evidenceIds, ...action.evidenceIds])].sort(asciiCompare) }
        : action,
    );
  }
  return [...merged.values()];
}
