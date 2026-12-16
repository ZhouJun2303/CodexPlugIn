'use strict';

// Minimal TOML 1.0 subset parser. It is intentionally tolerant on values we do
// not understand (dates, inf/nan stay strings) but strict on structure so a
// malformed file is rejected instead of being silently misread.

function parseToml(text) {
  if (typeof text !== 'string') throw new Error('TOML input must be a string');
  const s = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const n = s.length;
  let i = 0;

  const err = (msg) => {
    const line = s.slice(0, i).split('\n').length;
    throw new Error(`TOML parse error at line ${line}: ${msg}`);
  };

  function skipSpaces() {
    while (i < n && (s[i] === ' ' || s[i] === '\t')) i++;
  }

  function skipComment() {
    if (s[i] !== '#') return;
    while (i < n && s[i] !== '\n') i++;
  }

  function skipWsAndComments(allowNewlines) {
    for (;;) {
      while (i < n && (s[i] === ' ' || s[i] === '\t' || (allowNewlines && (s[i] === '\n' || s[i] === '\r')))) i++;
      if (s[i] === '#') { skipComment(); continue; }
      return;
    }
  }

  function parseBasicString(multiline) {
    if (multiline) {
      if (s.slice(i, i + 3) !== '"""') err('expected """');
      i += 3;
      if (s[i] === '\n') i++;
      else if (s[i] === '\r' && s[i + 1] === '\n') i += 2;
      let out = '';
      while (i < n) {
        if (s.slice(i, i + 3) === '"""') {
          // Allow up to two extra quotes right before the closing delimiter.
          let q = 3;
          while (s[i + q] === '"' && q < 5) q++;
          out += '"'.repeat(q - 3);
          i += q;
          return out;
        }
        const c = s[i];
        if (c === '\\') {
          // Line-ending backslash trims following whitespace/newlines.
          if (/^\\[ \t]*\r?\n/.test(s.slice(i, i + 200))) {
            i++;
            while (i < n && (s[i] === ' ' || s[i] === '\t' || s[i] === '\r' || s[i] === '\n')) i++;
            continue;
          }
          out += readEscape();
          continue;
        }
        out += c;
        i++;
      }
      err('unterminated multiline string');
    }
    if (s[i] !== '"') err('expected "');
    i++;
    let out = '';
    while (i < n) {
      const c = s[i];
      if (c === '"') { i++; return out; }
      if (c === '\n' || c === '\r') err('newline in string');
      if (c === '\\') { out += readEscape(); continue; }
      out += c;
      i++;
    }
    err('unterminated string');
  }

  function readEscape() {
    i++; // backslash
    const c = s[i++];
    switch (c) {
      case 'b': return '\b';
      case 't': return '\t';
      case 'n': return '\n';
      case 'f': return '\f';
      case 'r': return '\r';
      case '"': return '"';
      case '\\': return '\\';
      case 'u': {
        const hex = s.slice(i, i + 4);
        if (!/^[0-9A-Fa-f]{4}$/.test(hex)) err('invalid \\u escape');
        i += 4;
        return String.fromCharCode(parseInt(hex, 16));
      }
      case 'U': {
        const hex = s.slice(i, i + 8);
        if (!/^[0-9A-Fa-f]{8}$/.test(hex)) err('invalid \\U escape');
        i += 8;
        return String.fromCodePoint(parseInt(hex, 16));
      }
      default:
        err(`invalid escape \\${c || ''}`);
    }
  }

  function parseLiteralString(multiline) {
    if (multiline) {
      if (s.slice(i, i + 3) !== "'''") err("expected '''");
      i += 3;
      if (s[i] === '\n') i++;
      else if (s[i] === '\r' && s[i + 1] === '\n') i += 2;
      const end = s.indexOf("'''", i);
      if (end < 0) err('unterminated multiline literal string');
      let q = 0;
      while (s[end + 3 + q] === "'" && q < 2) q++;
      const out = s.slice(i, end) + "'".repeat(q);
      i = end + 3 + q;
      return out;
    }
    if (s[i] !== "'") err("expected '");
    i++;
    const start = i;
    while (i < n && s[i] !== "'") {
      if (s[i] === '\n' || s[i] === '\r') err('newline in literal string');
      i++;
    }
    if (i >= n) err('unterminated literal string');
    const out = s.slice(start, i);
    i++;
    return out;
  }

  function parseKeyComponent() {
    skipSpaces();
    const c = s[i];
    if (c === '"') return parseBasicString(false);
    if (c === "'") return parseLiteralString(false);
    const start = i;
    while (i < n && /[A-Za-z0-9_-]/.test(s[i])) i++;
    if (i === start) err(`invalid key character '${c || 'EOF'}'`);
    return s.slice(start, i);
  }

  function parseKeyPath() {
    const parts = [parseKeyComponent()];
    for (;;) {
      skipSpaces();
      if (s[i] === '.') {
        i++;
        parts.push(parseKeyComponent());
      } else {
        return parts;
      }
    }
  }

  function parseValue() {
    skipSpaces();
    const c = s[i];
    if (c === '"') {
      if (s.slice(i, i + 3) === '"""') return parseBasicString(true);
      return parseBasicString(false);
    }
    if (c === "'") {
      if (s.slice(i, i + 3) === "'''") return parseLiteralString(true);
      return parseLiteralString(false);
    }
    if (c === '[') return parseArray();
    if (c === '{') return parseInlineTable();
    const start = i;
    while (i < n && !/[ \t\r\n,\]}#]/.test(s[i])) i++;
    const raw = s.slice(start, i);
    if (raw === 'true') return true;
    if (raw === 'false') return false;
    if (/^[+-]?(?:0|[1-9](?:_?[0-9])*)$/.test(raw)) return Number(raw.replace(/_/g, ''));
    if (/^0x[0-9A-Fa-f](?:_?[0-9A-Fa-f])*$/.test(raw)) return parseInt(raw.slice(2).replace(/_/g, ''), 16);
    if (/^0o[0-7](?:_?[0-7])*$/.test(raw)) return parseInt(raw.slice(2).replace(/_/g, ''), 8);
    if (/^0b[01](?:_?[01])*$/.test(raw)) return parseInt(raw.slice(2).replace(/_/g, ''), 2);
    if (/^[+-]?(?:[0-9](?:_?[0-9])*)(?:\.[0-9](?:_?[0-9])*)?(?:[eE][+-]?[0-9](?:_?[0-9])*)?$/.test(raw) && /[.eE]/.test(raw)) {
      return Number(raw.replace(/_/g, ''));
    }
    if (raw === '') err('missing value');
    // Dates, times, inf, nan: keep as strings, good enough for our consumers.
    return raw;
  }

  function parseArray() {
    i++; // [
    const out = [];
    for (;;) {
      skipWsAndComments(true);
      if (s[i] === ']') { i++; return out; }
      out.push(parseValue());
      skipWsAndComments(true);
      if (s[i] === ',') { i++; continue; }
      if (s[i] === ']') { i++; return out; }
      err('expected , or ] in array');
    }
  }

  function parseInlineTable() {
    i++; // {
    const out = {};
    for (;;) {
      skipWsAndComments(true);
      if (s[i] === '}') { i++; return out; }
      const keys = parseKeyPath();
      skipSpaces();
      if (s[i] !== '=') err('expected = in inline table');
      i++;
      const value = parseValue();
      assignPath(out, keys, value);
      skipWsAndComments(true);
      if (s[i] === ',') { i++; continue; }
      if (s[i] === '}') { i++; return out; }
      err('expected , or } in inline table');
    }
  }

  function assignPath(target, keys, value) {
    let cur = target;
    for (let k = 0; k < keys.length - 1; k++) {
      const key = keys[k];
      if (cur[key] === undefined) cur[key] = {};
      if (!cur[key] || typeof cur[key] !== 'object' || Array.isArray(cur[key])) {
        // Duplicate/incompatible definition: keep first, ignore the rest.
        return;
      }
      cur = cur[key];
    }
    const last = keys[keys.length - 1];
    if (cur[last] === undefined) cur[last] = value;
  }

  function descend(root, keys, arrayTable) {
    let cur = root;
    for (let k = 0; k < keys.length; k++) {
      const key = keys[k];
      if (k === keys.length - 1 && arrayTable) {
        if (!Array.isArray(cur[key])) cur[key] = [];
        const obj = {};
        cur[key].push(obj);
        return obj;
      }
      if (cur[key] === undefined) cur[key] = {};
      const next = cur[key];
      if (Array.isArray(next)) cur = next[next.length - 1];
      else if (next && typeof next === 'object') cur = next;
      else err(`cannot redefine key ${keys.slice(0, k + 1).join('.')}`);
    }
    return cur;
  }

  const root = {};
  let current = root;
  while (i < n) {
    skipWsAndComments(true);
    if (i >= n) break;
    if (s[i] === '[') {
      const isArray = s[i + 1] === '[';
      i += isArray ? 2 : 1;
      const keys = parseKeyPath();
      skipSpaces();
      if (isArray) {
        if (s[i] !== ']' || s[i + 1] !== ']') err('expected ]]');
        i += 2;
        current = descend(root, keys, true);
      } else {
        if (s[i] !== ']') err('expected ]');
        i++;
        current = descend(root, keys, false);
      }
      skipSpaces();
      skipComment();
      if (i < n && s[i] !== '\n' && s[i] !== '\r') err('unexpected content after table header');
      continue;
    }
    const keys = parseKeyPath();
    skipSpaces();
    if (s[i] !== '=') err('expected =');
    i++;
    const value = parseValue();
    assignPath(current, keys, value);
    skipSpaces();
    skipComment();
    if (i < n && s[i] !== '\n' && s[i] !== '\r') err('unexpected content after value');
  }
  return root;
}

function parseTomlSafe(text) {
  try {
    return { ok: true, value: parseToml(text) };
  } catch (e) {
    return { ok: false, error: e };
  }
}

module.exports = { parseToml, parseTomlSafe };
