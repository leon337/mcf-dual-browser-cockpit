/**
 * Standardizes page-side script serialization for WebContents.executeJavaScript.
 *
 * Dependencies are emitted as named function declarations inside the IIFE scope
 * in the exact order provided, followed by a JSON-serialized args object.
 */
export function buildInjectedScript(fn, args = {}, { deps = [], async = false, markers = [] } = {}) {
  if (typeof fn !== 'function') {
    throw new TypeError('injected_script_fn_required');
  }
  const markerLines = (Array.isArray(markers) ? markers : [])
    .filter(name => typeof name === 'string' && /^[A-Z0-9_]+$/.test(name))
    .map(name => `const ${name} = true;`);
  const depLines = (Array.isArray(deps) ? deps : []).map((dep) => {
    if (typeof dep === 'function') return dep.toString();
    if (dep && typeof dep === 'object' && typeof dep.name === 'string' && typeof dep.fn === 'function') {
      return `const ${dep.name} = ${dep.fn.toString()};`;
    }
    throw new TypeError('invalid_injected_dependency');
  });
  const header = async ? '(async () => {' : '(() => {';
  const invoke = async
    ? `return await (${fn.toString()})(${JSON.stringify(args)});`
    : `return (${fn.toString()})(${JSON.stringify(args)});`;
  return [header, ...markerLines, ...depLines, invoke, '})()'].join('\n');
}
