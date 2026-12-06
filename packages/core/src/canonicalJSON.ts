/**
 * canonicalJSON: JSON with object keys sorted recursively (UTF-16 code-unit order,
 * i.e. default Array.prototype.sort), no whitespace, `undefined` fields omitted.
 * Everything else follows JSON.stringify exactly (NaN/Infinity -> null, toJSON honoured,
 * undefined/functions inside arrays -> null), so the output re-parses to an equal value
 * and canonicalJSON(JSON.parse(canonicalJSON(x))) === canonicalJSON(x).
 */
export function canonicalJSON(value: unknown): string {
  const out = serialize(value);
  if (out === undefined) throw new TypeError("canonicalJSON: top-level value is not serializable");
  return out;
}

function serialize(value: unknown): string | undefined {
  if (value !== null && typeof value === "object" && typeof (value as { toJSON?: unknown }).toJSON === "function") {
    value = (value as { toJSON: () => unknown }).toJSON();
  }
  if (value === null) return "null";
  switch (typeof value) {
    case "string":
    case "boolean":
      return JSON.stringify(value);
    case "number":
      return Number.isFinite(value) ? JSON.stringify(value) : "null";
    case "bigint":
      throw new TypeError("canonicalJSON: bigint is not supported");
    case "undefined":
    case "function":
    case "symbol":
      return undefined;
  }
  if (Array.isArray(value)) {
    return "[" + value.map((v) => serialize(v) ?? "null").join(",") + "]";
  }
  const obj = value as Record<string, unknown>;
  const parts: string[] = [];
  for (const key of Object.keys(obj).sort()) {
    const v = serialize(obj[key]);
    if (v !== undefined) parts.push(JSON.stringify(key) + ":" + v);
  }
  return "{" + parts.join(",") + "}";
}
