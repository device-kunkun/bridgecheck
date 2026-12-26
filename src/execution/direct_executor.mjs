export function encodeDirect(operation, semanticInput = {}) {
  let path = operation.path;
  const query = [];
  const headers = {};
  const cookies = {};
  const cookiePairs = [];
  for (const parameter of operation.parameters ?? []) {
    const value = semanticInput[parameter.name];
    if (value === undefined) continue;
    if (parameter.in === 'path') {
      path = path.replace(`{${parameter.name}}`, encodeURIComponent(String(value)));
    }
    if (parameter.in === 'header') {
      headers[parameter.name] = String(value);
    }
    if (parameter.in === 'cookie') {
      const encoded = Array.isArray(value) ? value.map(String).join(',') : String(value);
      cookies[parameter.name] = encoded;
      cookiePairs.push(`${parameter.name}=${encoded}`);
    }
    if (parameter.in === 'query') {
      const style = parameter.style ?? 'form';
      const explode = parameter.explode ?? style === 'form';
      if (Array.isArray(value) && explode) {
        value.forEach((item) => query.push([parameter.name, String(item)]));
      } else if (style === 'deepObject' && value && typeof value === 'object') {
        Object.entries(value).forEach(([key, item]) => query.push([`${parameter.name}[${key}]`, String(item)]));
      } else if (style === 'pipeDelimited' && Array.isArray(value)) {
        query.push([parameter.name, value.map(String).join('|')]);
      } else if (style === 'spaceDelimited' && Array.isArray(value)) {
        query.push([parameter.name, value.map(String).join(' ')]);
      } else {
        query.push([parameter.name, Array.isArray(value) ? value.join(',') : String(value)]);
      }
    }
  }
  if (cookiePairs.length > 0) {
    headers.Cookie = cookiePairs.join('; ');
  }
  return {
    method: operation.method.toUpperCase(),
    path,
    query,
    headers,
    cookies,
    body: semanticInput.body ?? null,
  };
}
