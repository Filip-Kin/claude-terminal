// An allow-list for JSON: what a value may be, level by level. check() refuses everything the schema
// does not name (request bodies); pick() drops it (answers). Both run in the proxy's container.

export type Schema =
  | { kind: "string" | "number" | "boolean" }
  | { kind: "one"; of: readonly (string | number)[]; label: string } // label: the refusal line
  | { kind: "object"; keys: Record<string, Schema> }
  | { kind: "map"; of: Schema } // free keys
  | { kind: "array"; of: Schema }
  | { kind: "anyObject" } // a tool's own arguments or result: any JSON inside one plain object
  | { kind: "any" } // plain data of any shape
  | { kind: "lazy"; get: () => Schema }; // a schema that holds itself

export const str: Schema = { kind: "string" };
export const num: Schema = { kind: "number" };
export const bool: Schema = { kind: "boolean" };
export const anyObject: Schema = { kind: "anyObject" };
export const any: Schema = { kind: "any" };
export const obj = (keys: Record<string, Schema>): Schema => ({ kind: "object", keys });
export const map = (of: Schema): Schema => ({ kind: "map", of });
export const arr = (of: Schema): Schema => ({ kind: "array", of });
export const one = (label: string, of: readonly (string | number)[]): Schema => ({ kind: "one", of, label });
export const lazy = (get: () => Schema): Schema => ({ kind: "lazy", get });

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
// a key that names something on every object ("constructor", "__proto__") is not a listed key
const listed = (keys: Record<string, Schema>, k: string): Schema | undefined => (Object.hasOwn(keys, k) ? keys[k] : undefined);
const MAX_DEPTH = 40;

// Whether JSON text holds more than `max` values: 16 MB of "{},{}," is a gigabyte once parsed, while a
// real request of that size is a few long strings. Counted on the bytes, before anything is parsed.
export function tooManyValues(json: Uint8Array, max: number): boolean {
  let n = 0, inString = false;
  for (let i = 0; i < json.length; i++) {
    const c = json[i];
    if (inString) { if (c === 92) i++; else if (c === 34) inString = false; }
    else if (c === 34) inString = true;
    else if ((c === 44 || c === 123 || c === 91) && ++n > max) return true; // , { [
  }
  return false;
}

// The first thing that is not allowed, as one short line, or null.
export function check(value: unknown, schema: Schema, at = "body", depth = 0): string | null {
  if (depth > MAX_DEPTH) return "Request nested too deep";
  const wrong = `Wrong type: ${at}`;
  switch (schema.kind) {
    case "string": return typeof value === "string" ? null : wrong;
    case "number": return typeof value === "number" && Number.isFinite(value) ? null : wrong;
    case "boolean": return typeof value === "boolean" ? null : wrong;
    case "one": return (typeof value === "string" || typeof value === "number") && schema.of.includes(value) ? null : schema.label;
    case "anyObject": return isObject(value) ? null : wrong;
    case "any": return null;
    case "lazy": return check(value, schema.get(), at, depth);
    case "array": {
      if (!Array.isArray(value)) return wrong;
      for (const item of value) {
        const bad = check(item, schema.of, at, depth + 1);
        if (bad) return bad;
      }
      return null;
    }
    case "object":
    case "map": {
      if (!isObject(value)) return wrong;
      for (const [k, v] of Object.entries(value)) {
        const next = schema.kind === "map" ? schema.of : listed(schema.keys, k);
        if (!next) return `Field not allowed: ${k.slice(0, 60)}`;
        const bad = check(v, next, k.slice(0, 60), depth + 1);
        if (bad) return bad;
      }
      return null;
    }
  }
}

// The same value with only what the schema names; a value of another type is dropped. `dropped` collects
// the names of what was left out (never the values).
export function pick(value: unknown, schema: Schema, dropped?: Set<string>, depth = 0): unknown {
  if (depth > MAX_DEPTH) return undefined;
  switch (schema.kind) {
    case "string": case "number": case "boolean": return typeof value === schema.kind ? value : undefined;
    case "one": return schema.of.includes(value as string) ? value : undefined;
    case "anyObject": return isObject(value) ? value : undefined;
    case "any": return value;
    case "lazy": return pick(value, schema.get(), dropped, depth);
    case "array": return Array.isArray(value) ? value.map((v) => pick(v, schema.of, dropped, depth + 1)).filter((v) => v !== undefined) : undefined;
    case "object":
    case "map": {
      if (!isObject(value)) return undefined;
      const out: [string, unknown][] = [];
      for (const [k, v] of Object.entries(value)) {
        const next = schema.kind === "map" ? schema.of : listed(schema.keys, k);
        const kept = next ? pick(v, next, dropped, depth + 1) : undefined;
        if (!next) dropped?.add(k.slice(0, 60));
        if (kept !== undefined) out.push([k, kept]);
      }
      return Object.fromEntries(out);
    }
  }
}
