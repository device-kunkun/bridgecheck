import { makeObligation, sha256, stableJson } from './obligation_ir.mjs';
import { assertLint } from './profile_linter.mjs';

export const PROVIDER_COMPILER = Object.freeze({
  version: 'evidence-compiler-v1.0.0',
  strictInlineModeLabel: 'evidence-compiler-v1.0.0-strict-inline',
});

function asciiCompare(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function resolveLocalRef(document, node, seen = new Set()) {
  if (!node || typeof node !== 'object' || typeof node.$ref !== 'string') {
    return { value: node, pointer: null, error: null };
  }
  if (!node.$ref.startsWith('#/')) {
    return { value: null, pointer: null, error: { reason: 'external-ref-unsupported', ref: node.$ref } };
  }
  if (seen.has(node.$ref)) {
    return { value: null, pointer: null, error: { reason: 'cyclic-local-ref', ref: node.$ref } };
  }
  seen.add(node.$ref);
  let target = document;
  for (const part of node.$ref.slice(2).split('/')) {
    const key = part.replaceAll('~1', '/').replaceAll('~0', '~');
    if (target === null || typeof target !== 'object') {
      return { value: null, pointer: null, error: { reason: 'unresolved-local-ref', ref: node.$ref } };
    }
    if (Array.isArray(target)) {
      if (!/^(?:0|[1-9][0-9]*)$/.test(key) || Number(key) >= target.length) {
        return { value: null, pointer: null, error: { reason: 'unresolved-local-ref', ref: node.$ref } };
      }
      target = target[Number(key)];
    } else {
      if (!Object.hasOwn(target, key)) {
        return { value: null, pointer: null, error: { reason: 'unresolved-local-ref', ref: node.$ref } };
      }
      target = target[key];
    }
  }
  const next = resolveLocalRef(document, target, seen);
  if (next.error) return next;
  return { value: next.value, pointer: next.pointer ?? node.$ref.slice(1), error: null };
}

function comparatorForLocation(location) {
  if (location === 'query') return 'exact-query-multimap';
  if (location === 'path') return 'exact-path';
  if (location === 'header') return 'exact-header';
  if (location === 'cookie') return 'exact-cookie';
  return null;
}

export function compileProviderObligationsWithDiagnostics(
  document,
  sourceText = stableJson(document),
  { strictInline = false, strictRefs = false } = {},
) {
  if (!document || typeof document !== 'object' || !document.paths || typeof document.paths !== 'object') {
    throw new TypeError('OpenAPI document must be an object containing a paths map');
  }
  const sourceSha256 = sha256(sourceText);
  const compilerVersion = strictInline
    ? PROVIDER_COMPILER.strictInlineModeLabel
    : PROVIDER_COMPILER.version;
  const configSha256 = sha256(
    stableJson({
      version: compilerVersion,
      strictInline,
      rules: ['oas-parameter-v1', 'oas-request-body-v1', 'oas-response-v1'],
    }),
  );

  const rawRecords = [];
  const diagnostics = [];

  for (const [pathName, pathItem] of Object.entries(document.paths).sort(([a], [b]) => asciiCompare(a, b))) {
    for (const method of ['get', 'post', 'put', 'patch', 'delete']) {
      const operation = pathItem?.[method];
      if (!operation) continue;
      const operationId = operation.operationId ?? `${method}-${pathName}`;

      const parameterEntries = [];
      for (const [idx, rawParam] of (pathItem.parameters ?? []).entries()) {
        parameterEntries.push({
          raw: rawParam,
          inlinePointer: `/paths/${escapePointer(pathName)}/parameters/${idx}`,
        });
      }
      for (const [idx, rawParam] of (operation.parameters ?? []).entries()) {
        parameterEntries.push({
          raw: rawParam,
          inlinePointer: `/paths/${escapePointer(pathName)}/${method}/parameters/${idx}`,
        });
      }

      const effectiveParams = new Map();
      for (const entry of parameterEntries) {
        if (entry.raw?.$ref && strictInline) {
          diagnostics.push({ operationId, pointer: entry.inlinePointer, reason: 'skipped-ref-strict-inline', ref: entry.raw.$ref });
          continue;
        }
        const resolved = entry.raw?.$ref
          ? resolveLocalRef(document, entry.raw)
          : { value: entry.raw, pointer: null, error: null };
        if (resolved.error) {
          diagnostics.push({ operationId, pointer: entry.inlinePointer, ...resolved.error });
          if (strictRefs) {
            throw new Error(`Failed to resolve parameter $ref in ${operationId}: ${resolved.error.reason} (${resolved.error.ref})`);
          }
          continue;
        }
        const parameter = resolved.value;
        if (!parameter || !parameter.name || !parameter.in) continue;
        const ruleId = comparatorForLocation(parameter.in);
        if (!ruleId) continue;
        const style = parameter.style ?? defaultStyle(parameter.in);
        const explode = parameter.explode ?? defaultExplode(style);
        const key = `${parameter.in}:${parameter.name}`;
        effectiveParams.set(key, {
          parameter,
          style,
          explode,
          ruleId,
          pointer: resolved.pointer ?? entry.inlinePointer,
        });
      }

      let paramIndex = 0;
      for (const { parameter, style, explode, ruleId, pointer } of effectiveParams.values()) {
        rawRecords.push({
          baseId: `obl-${slug(operationId)}-param-${paramIndex}`,
          uniqueKey: `${operationId}|${pointer}|param|${parameter.in}|${parameter.name}`,
          operationId,
          evidenceClass: 'provider',
          sourceSha256,
          jsonPointer: pointer,
          kind: 'parameter-serialization',
          extractionRule: 'oas-parameter-v1',
          factParameters: {
            name: parameter.name,
            in: parameter.in,
            style,
            explode,
          },
          comparatorRule: ruleId,
          comparatorParameters: {
            sourcePointer: pointer,
            name: parameter.name,
            in: parameter.in,
          },
          configSha256,
          compilerVersion,
        });
        paramIndex += 1;
      }

      const rawRequestBody = operation.requestBody;
      let requestBody = null;
      let requestBodyBasePointer = `/paths/${escapePointer(pathName)}/${method}/requestBody`;
      if (rawRequestBody) {
        if (rawRequestBody.$ref) {
          if (strictInline) {
            diagnostics.push({ operationId, pointer: requestBodyBasePointer, reason: 'skipped-ref-strict-inline', ref: rawRequestBody.$ref });
          } else {
            const resolved = resolveLocalRef(document, rawRequestBody);
            if (resolved.error) {
              diagnostics.push({ operationId, pointer: requestBodyBasePointer, ...resolved.error });
              if (strictRefs) {
                throw new Error(`Failed to resolve requestBody $ref in ${operationId}: ${resolved.error.reason} (${resolved.error.ref})`);
              }
            } else {
              requestBody = resolved.value;
              if (resolved.pointer) requestBodyBasePointer = resolved.pointer;
            }
          }
        } else {
          requestBody = rawRequestBody;
        }
      }

      if (requestBody) {
        for (const [mediaType, media] of Object.entries(requestBody.content ?? {}).sort(([a], [b]) => asciiCompare(a, b))) {
          const pointer = `${requestBodyBasePointer}/content/${escapePointer(mediaType)}`;
          const normalizedMedia = mediaType.split(';')[0].trim().toLowerCase();
          rawRecords.push({
            baseId: `obl-${slug(operationId)}-body-${slug(mediaType)}`,
            uniqueKey: `${operationId}|${pointer}|body|${mediaType}`,
            operationId,
            evidenceClass: 'provider',
            sourceSha256,
            jsonPointer: pointer,
            kind: normalizedMedia === 'application/octet-stream' ? 'request-body' : 'request-media',
            extractionRule: 'oas-request-body-v1',
            factParameters: { mediaType: normalizedMedia, format: media?.schema?.format ?? null },
            comparatorRule: normalizedMedia === 'application/octet-stream' ? 'exact-bytes' : 'exact-media',
            comparatorParameters: { sourcePointer: pointer, mediaType: normalizedMedia },
            configSha256,
            compilerVersion,
          });
        }
      }

      for (const [status, rawResponse] of Object.entries(operation.responses ?? {}).sort(([a], [b]) => asciiCompare(a, b))) {
        if (!/^\d{3}$/.test(status)) {
          diagnostics.push({
            operationId,
            pointer: `/paths/${escapePointer(pathName)}/${method}/responses/${escapePointer(status)}`,
            reason: 'unsupported-response-status-key',
            statusKey: status,
          });
          continue;
        }
        let response = rawResponse;
        let pointer = `/paths/${escapePointer(pathName)}/${method}/responses/${status}`;
        if (rawResponse?.$ref && !strictInline) {
          const resolved = resolveLocalRef(document, rawResponse);
          if (resolved.error) {
            diagnostics.push({ operationId, pointer, ...resolved.error });
            if (strictRefs) {
              throw new Error(`Failed to resolve response $ref in ${operationId}: ${resolved.error.reason} (${resolved.error.ref})`);
            }
            continue;
          }
          response = resolved.value;
          if (resolved.pointer) pointer = resolved.pointer;
        }
        rawRecords.push({
          baseId: `obl-${slug(operationId)}-status-${status}`,
          uniqueKey: `${operationId}|${pointer}|status|${status}`,
          operationId,
          evidenceClass: 'provider',
          sourceSha256,
          jsonPointer: pointer,
          kind: 'declared-status',
          extractionRule: 'oas-response-v1',
          factParameters: {
            status: Number(status),
            mediaTypes: Object.keys(response?.content ?? {}).sort(asciiCompare),
          },
          comparatorRule: 'exact-status',
          comparatorParameters: { sourcePointer: pointer, status: Number(status) },
          configSha256,
          compilerVersion,
        });
      }
    }
  }

  // Disambiguate colliding baseIds deterministically so every obligationId is globally unique.
  const baseCounts = new Map();
  for (const rec of rawRecords) {
    baseCounts.set(rec.baseId, (baseCounts.get(rec.baseId) ?? 0) + 1);
  }
  const seenIds = new Set();
  const obligations = rawRecords.map((rec) => {
    const obligationId =
      baseCounts.get(rec.baseId) > 1
        ? `${rec.baseId}-${sha256(rec.uniqueKey).slice(0, 8)}`
        : rec.baseId;
    if (seenIds.has(obligationId)) {
      throw new Error(`Duplicate obligationId generated: ${obligationId}`);
    }
    seenIds.add(obligationId);
    return build({ ...rec, obligationId });
  });

  return {
    obligations: Object.freeze(obligations.sort((a, b) => asciiCompare(a.obligationId, b.obligationId))),
    diagnostics: Object.freeze(diagnostics),
  };
}

export function compileProviderObligations(
  document,
  sourceText = stableJson(document),
  options = {},
) {
  return compileProviderObligationsWithDiagnostics(document, sourceText, options).obligations;
}

function build(input) {
  return assertLint(
    makeObligation({
      obligationId: input.obligationId,
      operationId: input.operationId,
      evidenceClass: input.evidenceClass,
      provenance: { sourceSha256: input.sourceSha256, jsonPointer: input.jsonPointer },
      extractedFact: {
        kind: input.kind,
        parameters: input.factParameters,
        ruleId: input.extractionRule,
      },
      directObservation: {
        extractorRuleId: input.extractionRule,
        requiredFields: ['request', 'response'],
      },
      autObservation: {
        interpreterPolicyId: 'mcp-semantic-v1-exact',
        requiredSemanticFacts: ['request', 'outcome'],
      },
      comparison: {
        kind: input.kind,
        parameters: input.comparatorParameters,
        ruleId: input.comparatorRule,
      },
      availability: { ruleId: 'paired-observation-present-v1' },
      compiler: {
        version: input.compilerVersion,
        configSha256: input.configSha256,
      },
    }),
  );
}

function escapePointer(value) {
  return String(value).replace(/~/g, '~0').replace(/\//g, '~1');
}

function slug(value) {
  return String(value)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '') || 'op';
}

function defaultStyle(location) {
  return location === 'query' || location === 'cookie' ? 'form' : 'simple';
}

// Per OpenAPI 3.x Parameter Object specification, explode defaults to true ONLY when style is 'form'.
function defaultExplode(style) {
  return style === 'form';
}
