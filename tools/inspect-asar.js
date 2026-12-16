#!/usr/bin/env node
'use strict';

// Dev utility for Electron ASAR files (with Electron asar integrity hashes).
// Usage:
//   node tools/inspect-asar.js info <app.asar> [--json]
//   node tools/inspect-asar.js list <app.asar> [pattern]
//   node tools/inspect-asar.js verify <app.asar>
//   node tools/inspect-asar.js cat <app.asar> <internal/path>

const fs = require('fs');
const crypto = require('crypto');

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function parseAsar(file) {
  const bytes = fs.readFileSync(file);
  if (bytes.length < 16) throw new Error('file too small');
  const first = bytes.readUInt32LE(0);
  const headerPickleSize = bytes.readUInt32LE(4);
  const payloadSize = bytes.readUInt32LE(8);
  const jsonLen = bytes.readUInt32LE(12);
  if (first !== 4) throw new Error('bad asar header (first uint32 != 4)');
  const pad = (4 - (jsonLen % 4)) % 4;
  if (payloadSize !== 4 + jsonLen + pad) throw new Error('payloadSize mismatch');
  if (headerPickleSize !== 4 + payloadSize) throw new Error('headerPickleSize mismatch');
  const baseOffset = 8 + headerPickleSize;
  if (16 + jsonLen > bytes.length || baseOffset > bytes.length) throw new Error('header out of range');
  const headerJson = bytes.subarray(16, 16 + jsonLen);
  const header = JSON.parse(headerJson.toString('utf8'));
  const files = [];
  const walk = (dir, prefix) => {
    for (const [name, entry] of Object.entries(dir.files || {})) {
      const p = prefix + name;
      if (entry.files) { walk(entry, p + '/'); continue; }
      files.push({
        path: p,
        size: entry.size || 0,
        offset: entry.unpacked ? -1 : Number(entry.offset),
        unpacked: !!entry.unpacked,
        integrity: entry.integrity || null,
        node: entry,
      });
    }
  };
  walk(header, '');
  return {
    bytes, header, headerJson, baseOffset,
    dataLength: bytes.length - baseOffset,
    files,
  };
}

function readEntry(asar, entry) {
  if (entry.unpacked) throw new Error('unpacked entry has no data inside the asar: ' + entry.path);
  return asar.bytes.subarray(asar.baseOffset + entry.offset, asar.baseOffset + entry.offset + entry.size);
}

function checkStructure(asar) {
  const errors = [];
  const groups = new Map();
  for (const f of asar.files) {
    if (f.unpacked) continue;
    if (f.offset < 0 || f.offset + f.size > asar.dataLength) errors.push('out of range: ' + f.path);
    const key = f.offset + ':' + f.size;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(f);
  }
  const keys = [...groups.keys()].map((k) => k.split(':').map(Number)).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let expected = 0;
  for (const [off, size] of keys) {
    if (off !== expected) { errors.push(`gap/overlap at data offset ${off} (expected ${expected})`); break; }
    expected += size;
  }
  if (expected !== asar.dataLength) errors.push(`data length mismatch: covered ${expected}, file has ${asar.dataLength}`);
  return errors;
}

function checkIntegrity(asar) {
  const errors = [];
  const BLOCK = 4 * 1024 * 1024;
  let checked = 0;
  for (const f of asar.files) {
    if (f.unpacked || !f.integrity) continue;
    const data = readEntry(asar, f);
    const hash = sha256(data);
    if (hash !== f.integrity.hash) { errors.push('whole-file hash mismatch: ' + f.path); continue; }
    if (Array.isArray(f.integrity.blocks)) {
      const bs = f.integrity.blockSize || BLOCK;
      const blocks = [];
      if (data.length === 0) blocks.push(sha256(Buffer.alloc(0)));
      else for (let i = 0; i < data.length; i += bs) blocks.push(sha256(data.subarray(i, Math.min(i + bs, data.length))));
      if (blocks.length !== f.integrity.blocks.length) { errors.push('block count mismatch: ' + f.path); continue; }
      for (let i = 0; i < blocks.length; i++) {
        if (blocks[i] !== f.integrity.blocks[i]) { errors.push(`block ${i} hash mismatch: ${f.path}`); break; }
      }
    }
    checked++;
  }
  return { errors, checked };
}

function main() {
  const [cmd, file, ...rest] = process.argv.slice(2);
  if (!cmd || !file) {
    console.log('Usage: node tools/inspect-asar.js <info|list|verify|cat> <app.asar> [args]');
    process.exit(2);
  }
  const asar = parseAsar(file);
  const fileSha = sha256(asar.bytes);
  const headerSha = sha256(asar.headerJson);

  if (cmd === 'info') {
    const structureErrors = checkStructure(asar);
    const integrity = checkIntegrity(asar);
    const summary = {
      file,
      fileSize: asar.bytes.length,
      fileSha256: fileSha,
      headerSize: asar.baseOffset,
      headerJsonBytes: asar.headerJson.length,
      headerSha256: headerSha,
      dataLength: asar.dataLength,
      entries: asar.files.length,
      packed: asar.files.filter((f) => !f.unpacked).length,
      unpacked: asar.files.filter((f) => f.unpacked).length,
      integrityChecked: integrity.checked,
      structureOk: structureErrors.length === 0,
      integrityOk: integrity.errors.length === 0,
      errors: [...structureErrors, ...integrity.errors].slice(0, 20),
    };
    if (rest.includes('--json')) console.log(JSON.stringify(summary, null, 2));
    else {
      for (const [k, v] of Object.entries(summary)) {
        if (k === 'errors') continue;
        console.log(`${k}: ${v}`);
      }
      if (summary.errors.length) console.log('errors:\n  ' + summary.errors.join('\n  '));
    }
    process.exit(summary.structureOk && summary.integrityOk ? 0 : 1);
  }

  if (cmd === 'list') {
    const pattern = rest[0] ? new RegExp(rest[0], 'i') : null;
    for (const f of asar.files) {
      if (pattern && !pattern.test(f.path)) continue;
      const flags = f.unpacked ? 'unpacked' : 'packed';
      console.log(`${String(f.size).padStart(9)}  ${flags.padEnd(8)}  ${f.unpacked ? '-' : String(f.offset).padStart(10)}  ${f.path}`);
    }
    return;
  }

  if (cmd === 'verify') {
    const structureErrors = checkStructure(asar);
    const integrity = checkIntegrity(asar);
    console.log(`header sha256: ${headerSha}`);
    console.log(`file sha256:   ${fileSha}`);
    console.log(`structure: ${structureErrors.length ? 'FAIL' : 'OK'}`);
    console.log(`integrity: ${integrity.errors.length ? 'FAIL' : 'OK'} (${integrity.checked} packed files checked)`);
    for (const e of [...structureErrors, ...integrity.errors].slice(0, 30)) console.log('  - ' + e);
    process.exit(structureErrors.length === 0 && integrity.errors.length === 0 ? 0 : 1);
  }

  if (cmd === 'cat') {
    const target = rest[0];
    if (!target) { console.error('missing internal path'); process.exit(2); }
    const entry = asar.files.find((f) => f.path === target);
    if (!entry) { console.error('not found: ' + target); process.exit(1); }
    if (entry.unpacked) { console.error('unpacked entry; extract manually from app.asar.unpacked'); process.exit(1); }
    process.stdout.write(readEntry(asar, entry));
    return;
  }

  console.error('unknown command: ' + cmd);
  process.exit(2);
}

try {
  main();
} catch (e) {
  console.error('ERROR: ' + (e && e.message || e));
  process.exit(1);
}
