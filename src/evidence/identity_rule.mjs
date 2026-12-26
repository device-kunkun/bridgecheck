const formats = new Set(['uuid-v4', 'hex64', 'positive-integer', 'integer', 'nonempty-string']);
const roles = new Set(['follow-up', 'read-back']);
const pointerPattern = /^(?:\/(?:[^/~]|~[01])+)+$/u;
const arrayIndexPattern = /^(?:0|[1-9][0-9]*)$/;

function validPointer(pointer) {
  return typeof pointer === 'string' && pointerPattern.test(pointer);
}

export function validIdentityRule(parameters, { requireReadback = true } = {}) {
  const binding = parameters?.binding;
  const uses = parameters?.uses;
  if (!validPointer(binding?.pointer) || !formats.has(binding.format) || !Array.isArray(uses)) {
    return false;
  }
  if (!uses.every((use) => roles.has(use?.role) && validPointer(use.pointer) && use.pointer !== binding.pointer)) {
    return false;
  }
  return (
    (!requireReadback || uses.some(({ role }) => role === 'read-back')) &&
    new Set(uses.map(({ pointer }) => pointer)).size === uses.length
  );
}

export function readPointer(observation, pointer) {
  if (!validPointer(pointer)) return undefined;
  let value = observation;
  for (const part of pointer.slice(1).split('/')) {
    const key = part.replaceAll('~1', '/').replaceAll('~0', '~');
    if (value === null || typeof value !== 'object') return undefined;
    if (Array.isArray(value)) {
      // RFC 6901: array reference tokens must be canonical non-negative integers, never JS properties like "length".
      if (!arrayIndexPattern.test(key)) return undefined;
      const idx = Number(key);
      if (idx >= value.length) return undefined;
      value = value[idx];
    } else {
      if (!Object.hasOwn(value, key)) return undefined;
      value = value[key];
    }
  }
  return value;
}

export function identityValue(value, format) {
  if (format === 'integer') return Number.isSafeInteger(value) ? value : undefined;
  if (format === 'positive-integer') return Number.isSafeInteger(value) && value > 0 ? value : undefined;
  if (typeof value !== 'string' || value.trim().length === 0) return undefined;
  if (format === 'nonempty-string') return value;
  if (
    format === 'uuid-v4' &&
    /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/iu.test(value)
  ) {
    return value.toLowerCase();
  }
  if (format === 'hex64' && /^[\da-f]{64}$/iu.test(value)) {
    return value.toLowerCase();
  }
  return undefined;
}
