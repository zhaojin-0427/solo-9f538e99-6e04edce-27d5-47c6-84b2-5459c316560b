// JSON helpers that serialize u64 bigints as JSON integers when they fit
// exactly in a JS safe integer, otherwise as decimal strings (documented).

export function jsonInt(value) {
  const b = typeof value === 'bigint' ? value : BigInt(value);
  if (b >= 0n && b <= BigInt(Number.MAX_SAFE_INTEGER)) return Number(b);
  return b.toString();
}

const BIGINT_REPLACER = (_key, value) => (typeof value === 'bigint' ? jsonInt(value) : value);

export function stringifyJson(value) {
  return JSON.stringify(value, BIGINT_REPLACER);
}

export function ndjsonLine(obj) {
  return JSON.stringify(obj, BIGINT_REPLACER) + '\n';
}
