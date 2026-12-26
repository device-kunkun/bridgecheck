export const MCP_INTERPRETER = Object.freeze({
  version: 'mcp-semantic-v1',
  exactStatusChannels: [
    'metadata.http.status',
    '_meta.http.status',
    'structuredContent.http.status',
    'structuredContent.httpStatus',
  ],
  errorClassChannels: [
    'isError',
    'metadata.http.errorClass',
    '_meta.http.errorClass',
    'structuredContent.http.errorClass',
  ],
  mediaChannels: [
    'metadata.http.contentType',
    '_meta.http.contentType',
    'structuredContent.http.contentType',
  ],
  forbiddenHeuristics: ['free-text-status', 'free-text-not-found', 'untyped-json-status'],
});

export function interpretMcp(result, precision = 'exact') {
  if (precision !== 'exact' && precision !== 'operational') {
    throw new TypeError(`precision must be 'exact' or 'operational', got: ${precision}`);
  }
  const statusCandidates = [
    result?.metadata?.http?.status,
    result?._meta?.http?.status,
    result?.structuredContent?.http?.status,
    result?.structuredContent?.httpStatus,
  ].filter(isValidHttpStatus);

  const distinctStatuses = [...new Set(statusCandidates)];
  const statusConflict = distinctStatuses.length > 1;
  const status = statusConflict ? null : distinctStatuses[0] ?? null;

  const typedClass = firstString([
    result?.metadata?.http?.errorClass,
    result?._meta?.http?.errorClass,
    result?.structuredContent?.http?.errorClass,
  ]);
  const isError = result?.isError === true;
  const media = firstString([
    result?.metadata?.http?.contentType,
    result?._meta?.http?.contentType,
    result?.structuredContent?.http?.contentType,
  ]);

  // Never synthesize a deterministic branch or errorClass when typed status channels conflict.
  const errorClass = statusConflict
    ? null
    : typedClass ?? (isError ? 'generic-error' : status != null ? branch(status) : null);
  const resolvedBranch = statusConflict
    ? null
    : status != null
      ? branch(status)
      : isError
        ? 'error'
        : 'success';

  return {
    policyId: `mcp-semantic-v1-${precision}`,
    status: precision === 'exact' ? status : null,
    exactStatus: status,
    statusConflict,
    conflictingStatuses: statusConflict ? distinctStatuses : [],
    errorClass,
    branch: resolvedBranch,
    media,
    binaryBase64:
      typeof result?.structuredContent?.bodyBase64 === 'string'
        ? result.structuredContent.bodyBase64
        : null,
    value: result?.structuredContent ?? null,
    available:
      !statusConflict &&
      (precision === 'exact' ? status != null || typedClass != null || isError : errorClass != null),
  };
}

function isValidHttpStatus(value) {
  return Number.isInteger(value) && value >= 100 && value <= 599;
}

function branch(status) {
  if (status >= 200 && status < 300) return 'success';
  if (status >= 300 && status < 400) return 'redirect';
  if (status >= 400 && status < 600) return 'error';
  return 'other';
}

function firstString(values) {
  return values.find((value) => typeof value === 'string' && value.length) ?? null;
}
