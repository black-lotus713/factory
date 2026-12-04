// Tiny YAML subset: enough for repo profiles, written by hand or by the factory.
//
// Parser supports: block maps, block lists (of scalars, maps or lists), `key:` followed by a
// nested block (also a list at the same indent), flow lists `[a, "b", 3]`, flow maps `{a: 1}`
// (flat), scalars (plain, "double" with JSON-style escapes, 'single' with '' escape, numbers,
// true/false, null/~), and `#` comments. Not supported (throws): anchors/aliases, tags,
// multi-line scalars (| and >), multiple documents, tabs for indentation.
//
// Emitter: block style for maps and lists of maps, flow style for lists of scalars, every
// string double-quoted (JSON escaping), so parse(stringify(x)) deep-equals x for any JSON-like
// value made of objects, arrays, strings, finite numbers, booleans and null.

class YamlError extends Error {
  constructor(msg, lineNo) {
    super(lineNo ? `yaml line ${lineNo}: ${msg}` : `yaml: ${msg}`);
    this.code = 'YAML_PARSE';
  }
}

// ---------- parser ----------

function stripComment(text) {
  let q = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q === '"') {
      if (c === '\\') i++;
      else if (c === '"') q = null;
    } else if (q === "'") {
      if (c === "'") {
        if (text[i + 1] === "'") i++;
        else q = null;
      }
    } else if (c === '"' || c === "'") {
      // quotes only open a quoted scalar at a token start
      if (i === 0 || /[\s,[{:-]/.test(text[i - 1])) q = c;
    } else if (c === '#' && (i === 0 || /\s/.test(text[i - 1]))) {
      return text.slice(0, i);
    }
  }
  return text;
}

function tokenize(src) {
  const out = [];
  const raw = String(src).replace(/^﻿/, '').split(/\r?\n/);
  for (let i = 0; i < raw.length; i++) {
    const line = raw[i];
    if (/^\s*(---|\.\.\.)\s*$/.test(line)) {
      if (out.length) throw new YamlError('multiple documents are not supported', i + 1);
      continue;
    }
    const m = /^( *)(.*)$/.exec(line);
    if (/^\t/.test(m[2]) && m[2].trim()) throw new YamlError('tabs are not allowed for indentation', i + 1);
    const text = stripComment(m[2]).trimEnd();
    if (!text.trim()) continue;
    out.push({ indent: m[1].length, text, no: i + 1 });
  }
  return out;
}

// Find the `key:` split in a line. Returns { key, rest } or null if the line is not a map entry.
function splitKey(text, no) {
  let key;
  let i;
  if (text[0] === '"' || text[0] === "'") {
    const end = scanQuoted(text, 0, no);
    key = parseQuoted(text.slice(0, end), no);
    i = end;
    while (text[i] === ' ') i++;
    if (text[i] !== ':') return null;
    if (i + 1 < text.length && text[i + 1] !== ' ') return null;
    return { key, rest: text.slice(i + 1).trim() };
  }
  if (text[0] === '[' || text[0] === '{') return null;
  for (i = 0; i < text.length; i++) {
    if (text[i] === ':' && (i + 1 === text.length || text[i + 1] === ' ')) {
      key = text.slice(0, i).trim();
      if (!key) return null;
      return { key, rest: text.slice(i + 1).trim() };
    }
  }
  return null;
}

function scanQuoted(text, start, no) {
  const q = text[start];
  for (let i = start + 1; i < text.length; i++) {
    if (q === '"' && text[i] === '\\') { i++; continue; }
    if (text[i] === q) {
      if (q === "'" && text[i + 1] === "'") { i++; continue; }
      return i + 1;
    }
  }
  throw new YamlError('unterminated quoted string', no);
}

function parseQuoted(tok, no) {
  if (tok[0] === '"') {
    try {
      // YAML double-quoted escapes are a superset of JSON's; the common ones agree.
      return JSON.parse(tok.replace(/\\\//g, '/'));
    } catch {
      throw new YamlError(`bad double-quoted string ${tok}`, no);
    }
  }
  return tok.slice(1, -1).replace(/''/g, "'");
}

function parsePlain(s) {
  if (s === '' || s === '~' || s === 'null' || s === 'Null' || s === 'NULL') return null;
  if (/^(true|True|TRUE)$/.test(s)) return true;
  if (/^(false|False|FALSE)$/.test(s)) return false;
  if (/^[-+]?(0|[1-9][0-9]*)$/.test(s)) return Number(s);
  if (/^[-+]?(0|[1-9][0-9]*)?\.[0-9]+([eE][-+]?[0-9]+)?$/.test(s) || /^[-+]?(0|[1-9][0-9]*)[eE][-+]?[0-9]+$/.test(s)) return Number(s);
  return s;
}

// Parse a flow value starting at text[i]; returns [value, nextIndex].
function parseFlow(text, i, no) {
  while (text[i] === ' ') i++;
  const c = text[i];
  if (c === '[') {
    const arr = [];
    i++;
    for (;;) {
      while (text[i] === ' ') i++;
      if (text[i] === ']') return [arr, i + 1];
      const [v, j] = parseFlow(text, i, no);
      arr.push(v);
      i = j;
      while (text[i] === ' ') i++;
      if (text[i] === ',') { i++; continue; }
      if (text[i] === ']') return [arr, i + 1];
      throw new YamlError('bad flow list', no);
    }
  }
  if (c === '{') {
    const obj = {};
    i++;
    for (;;) {
      while (text[i] === ' ') i++;
      if (text[i] === '}') return [obj, i + 1];
      let key;
      if (text[i] === '"' || text[i] === "'") {
        const end = scanQuoted(text, i, no);
        key = parseQuoted(text.slice(i, end), no);
        i = end;
      } else {
        const m = /^[^:,{}[\]]+/.exec(text.slice(i));
        if (!m) throw new YamlError('bad flow map key', no);
        key = m[0].trim();
        i += m[0].length;
      }
      while (text[i] === ' ') i++;
      if (text[i] !== ':') throw new YamlError('expected : in flow map', no);
      const [v, j] = parseFlow(text, i + 1, no);
      obj[key] = v;
      i = j;
      while (text[i] === ' ') i++;
      if (text[i] === ',') { i++; continue; }
      if (text[i] === '}') return [obj, i + 1];
      throw new YamlError('bad flow map', no);
    }
  }
  if (c === '"' || c === "'") {
    const end = scanQuoted(text, i, no);
    return [parseQuoted(text.slice(i, end), no), end];
  }
  const m = /^[^,\]}]*/.exec(text.slice(i));
  return [parsePlain(m[0].trim()), i + m[0].length];
}

function parseScalar(text, no) {
  const t = text.trim();
  if (/^[&*!|>]/.test(t)) throw new YamlError(`unsupported YAML feature in "${t}"`, no);
  if (t[0] === '[' || t[0] === '{' || t[0] === '"' || t[0] === "'") {
    const [v, end] = parseFlow(t, 0, no);
    if (t.slice(end).trim()) throw new YamlError(`unexpected text after value: "${t.slice(end)}"`, no);
    return v;
  }
  return parsePlain(t);
}

function isListLine(text) {
  return text === '-' || text.startsWith('- ');
}

class Parser {
  constructor(lines) {
    this.lines = lines;
    this.pos = 0;
  }

  peek() { return this.lines[this.pos]; }

  parseBlock(indent) {
    const ln = this.peek();
    if (!ln || ln.indent < indent) return null;
    return isListLine(ln.text) ? this.parseList(ln.indent) : this.parseMap(ln.indent);
  }

  parseList(indent) {
    const arr = [];
    for (;;) {
      const ln = this.peek();
      if (!ln || ln.indent < indent) break;
      if (ln.indent > indent) throw new YamlError('bad indentation', ln.no);
      if (!isListLine(ln.text)) break;
      const rest = ln.text.slice(1).replace(/^ +/, '');
      if (!rest) {
        this.pos++;
        const nxt = this.peek();
        arr.push(nxt && nxt.indent > indent ? this.parseBlock(nxt.indent) : null);
        continue;
      }
      // Re-read the remainder of the line as if it started a block one level deeper.
      const childIndent = indent + (ln.text.length - rest.length);
      if (isListLine(rest) || splitKey(rest, ln.no)) {
        this.lines[this.pos] = { indent: childIndent, text: rest, no: ln.no };
        arr.push(this.parseBlock(childIndent));
      } else {
        this.pos++;
        arr.push(parseScalar(rest, ln.no));
      }
    }
    return arr;
  }

  parseMap(indent) {
    const obj = {};
    for (;;) {
      const ln = this.peek();
      if (!ln || ln.indent < indent) break;
      if (ln.indent > indent) throw new YamlError('bad indentation', ln.no);
      if (isListLine(ln.text)) break;
      const kv = splitKey(ln.text, ln.no);
      if (!kv) throw new YamlError(`expected "key: value", got "${ln.text}"`, ln.no);
      if (Object.prototype.hasOwnProperty.call(obj, kv.key)) throw new YamlError(`duplicate key "${kv.key}"`, ln.no);
      this.pos++;
      if (kv.rest) {
        obj[kv.key] = parseScalar(kv.rest, ln.no);
      } else {
        const nxt = this.peek();
        if (nxt && (nxt.indent > indent || (nxt.indent === indent && isListLine(nxt.text)))) {
          obj[kv.key] = this.parseBlock(nxt.indent);
        } else {
          obj[kv.key] = null;
        }
      }
    }
    return obj;
  }
}

/** Parse YAML text (subset) into a JS value. Empty document => null. */
export function parse(src) {
  const lines = tokenize(src);
  if (!lines.length) return null;
  const p = new Parser(lines);
  const first = lines[0];
  let value;
  if (!isListLine(first.text) && !splitKey(first.text, first.no)) {
    if (lines.length > 1) throw new YamlError('unexpected content after a top-level scalar', lines[1].no);
    p.pos = 1;
    value = parseScalar(first.text, first.no);
  } else {
    value = p.parseBlock(first.indent);
  }
  if (p.pos < lines.length) throw new YamlError(`unexpected content "${lines[p.pos].text}"`, lines[p.pos].no);
  return value;
}

// ---------- emitter ----------

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isScalar = (v) => v === null || ['string', 'number', 'boolean'].includes(typeof v);

function emitScalar(v) {
  if (v === null) return 'null';
  if (typeof v === 'string') return JSON.stringify(v);
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) throw new Error('yaml: cannot emit non-finite number');
    return String(v);
  }
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  throw new Error(`yaml: cannot emit ${typeof v}`);
}

function emitKey(k) {
  return /^[A-Za-z_][A-Za-z0-9_.-]*$/.test(k) && !/^(true|false|null|yes|no|on|off|y|n)$/i.test(k) ? k : JSON.stringify(k);
}

function emitInline(v) {
  if (isScalar(v)) return emitScalar(v);
  if (Array.isArray(v)) {
    if (v.length === 0) return '[]';
    if (v.every(isScalar)) return `[${v.map(emitScalar).join(', ')}]`;
    return null;
  }
  if (isPlainObject(v) && Object.keys(v).length === 0) return '{}';
  return null;
}

function emitBlock(v, indent) {
  const pad = ' '.repeat(indent);
  const out = [];
  if (Array.isArray(v)) {
    for (const item of v) {
      const inl = emitInline(item);
      if (inl !== null) {
        out.push(`${pad}- ${inl}`);
      } else {
        const inner = emitBlock(item, indent + 2);
        out.push(`${pad}- ${inner[0].slice(indent + 2)}`, ...inner.slice(1));
      }
    }
    return out;
  }
  for (const [k, val] of Object.entries(v)) {
    if (val === undefined) continue;
    const inl = emitInline(val);
    if (inl !== null) out.push(`${pad}${emitKey(k)}: ${inl}`);
    else out.push(`${pad}${emitKey(k)}:`, ...emitBlock(val, indent + 2));
  }
  return out;
}

/** Emit a JS value as YAML (subset); parse(stringify(x)) deep-equals x. */
export function stringify(value, { header } = {}) {
  const head = header ? header.split('\n').map((l) => `# ${l}`.trimEnd()).join('\n') + '\n' : '';
  const inl = emitInline(value);
  if (inl !== null) return head + inl + '\n';
  return head + emitBlock(value, 0).join('\n') + '\n';
}

export default { parse, stringify };
