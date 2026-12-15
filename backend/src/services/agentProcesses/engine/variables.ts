/**
 * Plain values ↔ the engine's typed variables. termag writes strings,
 * booleans, numbers, null and JSON; it reads those back and leaves the rest
 * (`Object`, `Bytes`, `File`, `Xml`) to whoever knows their shape.
 */
import type { EngineVariable, EngineVariables, PlainValue } from './types';

export function toEngineVariable(value: PlainValue): EngineVariable {
  if (value === null) return { value: null, type: 'Null' };
  switch (typeof value) {
    case 'string': return { value, type: 'String' };
    case 'boolean': return { value, type: 'Boolean' };
    case 'number':
      if (!Number.isFinite(value)) throw new RangeError(`not a finite number: ${value}`);
      return Number.isSafeInteger(value) ? { value, type: 'Long' } : { value, type: 'Double' };
    default: return { value: JSON.stringify(value), type: 'Json' };
  }
}

export function toEngineVariables(values: Record<string, PlainValue>): EngineVariables {
  return Object.fromEntries(Object.entries(values).map(([k, v]) => [k, toEngineVariable(v)]));
}

/** The plain value of one variable, or undefined for a type termag doesn't read. */
export function plainValue(v: EngineVariable): PlainValue | undefined {
  switch (v.type) {
    case 'Null': return null;
    case 'String': case 'Date': return v.value == null ? null : String(v.value);
    case 'Boolean': return v.value == null ? null : Boolean(v.value);
    case 'Integer': case 'Long': case 'Short': case 'Double': return v.value == null ? null : Number(v.value);
    case 'Json':
      if (typeof v.value !== 'string') return (v.value ?? null) as PlainValue;
      try { return JSON.parse(v.value) as PlainValue; } catch { return undefined; }
    default: return undefined;
  }
}

/** The variables termag can read, as plain values; the others are left out. */
export function fromEngineVariables(vars: EngineVariables): Record<string, PlainValue> {
  const out: Record<string, PlainValue> = {};
  for (const [k, v] of Object.entries(vars)) {
    const p = plainValue(v);
    if (p !== undefined) out[k] = p;
  }
  return out;
}
