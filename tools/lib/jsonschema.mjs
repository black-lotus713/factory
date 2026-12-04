// Tiny JSON Schema validator (draft 2020-12 subset), zero dependencies.
// Supports: type (incl. "integer" and type arrays), required, properties,
// additionalProperties (bool or schema), patternProperties, propertyNames, enum, const, items,
// minItems, maxItems, uniqueItems, contains, pattern, minLength, maxLength, minimum, maximum,
// allOf, anyOf, oneOf, not, if/then/else, and local $ref ("#/$defs/name", "#/definitions/name").
// Unknown keywords are ignored (as in JSON Schema). Returns error strings with JSON-pointer-ish paths.

import { readFileSync } from 'node:fs';

function typeOf(v) {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  if (typeof v === 'number') return Number.isInteger(v) ? 'integer' : 'number';
  return typeof v;
}

function typeMatches(v, t) {
  const actual = typeOf(v);
  if (t === 'number') return actual === 'number' || actual === 'integer';
  return actual === t;
}

function deepEqual(a, b) {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) return a.length === b.length && a.every((x, i) => deepEqual(x, b[i]));
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  return ka.length === kb.length && ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && deepEqual(a[k], b[k]));
}

function resolveRef(root, ref) {
  if (!ref.startsWith('#')) throw new Error(`jsonschema: only local $ref supported, got ${ref}`);
  let node = root;
  for (const part of ref.slice(1).split('/').filter(Boolean)) {
    node = node?.[part.replace(/~1/g, '/').replace(/~0/g, '~')];
  }
  if (node === undefined) throw new Error(`jsonschema: unresolved $ref ${ref}`);
  return node;
}

function check(schema, v, at, root, errors) {
  if (schema === true || schema === undefined) return;
  if (schema === false) { errors.push(`${at || '/'}: not allowed`); return; }
  const where = at || '/';

  if (schema.$ref) check(resolveRef(root, schema.$ref), v, at, root, errors);

  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((t) => typeMatches(v, t))) {
      errors.push(`${where}: expected ${types.join(' or ')}, got ${typeOf(v)}`);
      return;
    }
  }
  if (schema.enum && !schema.enum.some((e) => deepEqual(e, v))) {
    errors.push(`${where}: ${JSON.stringify(v)} is not one of ${JSON.stringify(schema.enum)}`);
  }
  if (Object.prototype.hasOwnProperty.call(schema, 'const') && !deepEqual(schema.const, v)) {
    errors.push(`${where}: must equal ${JSON.stringify(schema.const)}`);
  }

  if (typeof v === 'string') {
    if (schema.minLength !== undefined && [...v].length < schema.minLength) errors.push(`${where}: shorter than ${schema.minLength}`);
    if (schema.maxLength !== undefined && [...v].length > schema.maxLength) errors.push(`${where}: longer than ${schema.maxLength}`);
    if (schema.pattern && !new RegExp(schema.pattern, 'u').test(v)) errors.push(`${where}: does not match ${schema.pattern}`);
  }
  if (typeof v === 'number') {
    if (schema.minimum !== undefined && v < schema.minimum) errors.push(`${where}: less than ${schema.minimum}`);
    if (schema.maximum !== undefined && v > schema.maximum) errors.push(`${where}: greater than ${schema.maximum}`);
  }

  if (Array.isArray(v)) {
    if (schema.minItems !== undefined && v.length < schema.minItems) errors.push(`${where}: fewer than ${schema.minItems} items`);
    if (schema.maxItems !== undefined && v.length > schema.maxItems) errors.push(`${where}: more than ${schema.maxItems} items`);
    if (schema.uniqueItems) {
      for (let i = 0; i < v.length; i++) {
        for (let j = i + 1; j < v.length; j++) {
          if (deepEqual(v[i], v[j])) errors.push(`${where}: items ${i} and ${j} are equal`);
        }
      }
    }
    if (schema.items !== undefined) v.forEach((item, i) => check(schema.items, item, `${at}/${i}`, root, errors));
    if (schema.contains !== undefined && !v.some((item) => validate(schema.contains, item, root).ok)) {
      errors.push(`${where}: no item matches "contains"`);
    }
  }

  if (typeOf(v) === 'object') {
    for (const req of schema.required || []) {
      if (!Object.prototype.hasOwnProperty.call(v, req) || v[req] === undefined) errors.push(`${at}/${req}: required`);
    }
    const props = schema.properties || {};
    const patterns = Object.entries(schema.patternProperties || {}).map(([p, s]) => [new RegExp(p, 'u'), s]);
    for (const [k, val] of Object.entries(v)) {
      if (val === undefined) continue;
      if (schema.propertyNames) check(schema.propertyNames, k, `${at}/${k}(name)`, root, errors);
      let known = false;
      if (Object.prototype.hasOwnProperty.call(props, k)) { known = true; check(props[k], val, `${at}/${k}`, root, errors); }
      for (const [re, s] of patterns) {
        if (re.test(k)) { known = true; check(s, val, `${at}/${k}`, root, errors); }
      }
      if (!known && schema.additionalProperties !== undefined) {
        if (schema.additionalProperties === false) errors.push(`${at}/${k}: unknown property`);
        else check(schema.additionalProperties, val, `${at}/${k}`, root, errors);
      }
    }
  }

  if (schema.allOf) for (const s of schema.allOf) check(s, v, at, root, errors);
  if (schema.anyOf && !schema.anyOf.some((s) => validate(s, v, root).ok)) errors.push(`${where}: matches none of anyOf`);
  if (schema.oneOf) {
    const n = schema.oneOf.filter((s) => validate(s, v, root).ok).length;
    if (n !== 1) errors.push(`${where}: matches ${n} of oneOf (need exactly 1)`);
  }
  if (schema.not !== undefined && validate(schema.not, v, root).ok) errors.push(`${where}: matches a forbidden schema`);
  if (schema.if !== undefined) {
    if (validate(schema.if, v, root).ok) { if (schema.then !== undefined) check(schema.then, v, at, root, errors); }
    else if (schema.else !== undefined) check(schema.else, v, at, root, errors);
  }
}

/** Validate value against schema. root is used for $ref (defaults to schema). */
export function validate(schema, value, root = schema) {
  const errors = [];
  check(schema, value, '', root, errors);
  return { ok: errors.length === 0, errors };
}

export default { validate };

const SCHEMA_DIR = new URL('../../schemas/', import.meta.url);
const schemaCache = new Map();

/** Load a schema from the factory's schemas/ dir by short name ('status' => status.schema.json). */
export function loadSchema(name) {
  if (!schemaCache.has(name)) {
    schemaCache.set(name, JSON.parse(readFileSync(new URL(`${name}.schema.json`, SCHEMA_DIR), 'utf8')));
  }
  return schemaCache.get(name);
}
