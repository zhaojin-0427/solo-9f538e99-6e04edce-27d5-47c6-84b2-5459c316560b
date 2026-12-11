// HSPK/1 — Heap Snapshot PacKage binary format.
//
// File layout (all integers little-endian; varints are unsigned LEB128):
//
//   offset  size  field
//   0       8     magic = 48 53 50 4B 2D 56 31 00  ("HSPK-V1\0")
//   8       2     format version, u16LE = 1
//   10      1     flags: bit0 (0x01) = body is a zlib (RFC1950) stream;
//                 all other bits must be zero
//   11      1     reserved, must be 0
//   12      4     body_len, u32LE: length of the stored (possibly compressed) body
//   16      4     orig_len, u32LE: length of the uncompressed body
//   20      4     reserved2, u32LE = 0
//   24      ..   body (body_len bytes)
//   24+bl   4     crc32 (IEEE) over every preceding byte (header + body)
//
// The uncompressed body is three TLV sections in fixed order:
//   type=1 roots   payload: uvar root_count; each:
//                    uvar name_byte_len | UTF-8 name (non-empty)
//                    uvar type_byte_len | UTF-8 type (non-empty)
//                    uvar target_object_id (positive, must exist)
//   type=2 objects payload: uvar object_count; each:
//                    uvar id (positive, unique) | uvar byte_size (>= 0)
//   type=3 edges    payload: uvar edge_count; each:
//                    uvar src_id | uvar dst_id (both must exist)
// Each TLV section: u8 type | uvar payload_len | payload bytes.
// The body must end exactly after the third section (no trailing bytes).

import zlib from 'node:zlib';
import { crc32 } from './crc.js';

export const MAGIC = Buffer.from([0x48, 0x53, 0x50, 0x4b, 0x2d, 0x56, 0x31, 0x00]);
export const FORMAT_VERSION = 1;
export const FLAG_COMPRESSED = 0x01;
export const HEADER_LEN = 24;
export const CRC_LEN = 4;

export const SECTION_ROOTS = 1;
export const SECTION_OBJECTS = 2;
export const SECTION_EDGES = 3;

export const DEFAULT_LIMITS = Object.freeze({
  maxRoots: 10_000,
  maxObjects: 300_000,
  maxEdges: 2_000_000,
  maxRootNameBytes: 256,
  maxRootTypeBytes: 128,
  maxDecompressedBytes: 32 * 1024 * 1024,
});

const UTF8_FATAL = new TextDecoder('utf-8', { fatal: true });

export class HspFormatError extends Error {
  constructor(code, reason) {
    super(reason);
    this.name = 'HspFormatError';
    this.code = code;
  }
}

export function toBigInt(v) {
  if (typeof v === 'bigint') return v;
  if (typeof v === 'number') {
    if (!Number.isInteger(v) || v < 0) throw new HspFormatError('BAD_VALUE', `expected non-negative integer, got ${v}`);
    return BigInt(v);
  }
  if (typeof v === 'string' && /^\d+$/.test(v)) return BigInt(v);
  throw new HspFormatError('BAD_VALUE', `cannot encode integer value: ${String(v)}`);
}

// ---------- writers ----------

export function encodeVarint(value) {
  let v = toBigInt(value);
  if (v < 0n) throw new HspFormatError('BAD_VALUE', 'varint must be non-negative');
  if (v > 0xffffffffffffffffn) throw new HspFormatError('BAD_VALUE', 'varint exceeds u64');
  const out = [];
  while (v >= 0x80n) {
    out.push(Number(v & 0x7fn) | 0x80);
    v >>= 7n;
  }
  out.push(Number(v));
  return Buffer.from(out);
}

export class Writer {
  constructor(initialCapacity = 256) {
    this.buf = Buffer.allocUnsafe(initialCapacity);
    this.pos = 0;
  }
  ensure(n) {
    if (this.pos + n <= this.buf.length) return;
    let cap = this.buf.length;
    while (cap < this.pos + n) cap *= 2;
    const next = Buffer.allocUnsafe(cap);
    this.buf.copy(next, 0, 0, this.pos);
    this.buf = next;
  }
  push(buf) {
    this.ensure(buf.length);
    buf.copy(this.buf, this.pos);
    this.pos += buf.length;
    return this;
  }
  u8(v) {
    this.ensure(1);
    this.buf[this.pos++] = v & 0xff;
    return this;
  }
  u16le(v) {
    this.ensure(2);
    this.buf.writeUInt16LE(v & 0xffff, this.pos);
    this.pos += 2;
    return this;
  }
  u32le(v) {
    this.ensure(4);
    this.buf.writeUInt32LE(v >>> 0, this.pos);
    this.pos += 4;
    return this;
  }
  varint(value) {
    let v = toBigInt(value);
    if (v < 0n || v > 0xffffffffffffffffn) {
      throw new HspFormatError('BAD_VALUE', 'varint must be a non-negative u64');
    }
    this.ensure(10);
    while (v >= 0x80n) {
      this.buf[this.pos++] = Number(v & 0x7fn) | 0x80;
      v >>= 7n;
    }
    this.buf[this.pos++] = Number(v);
    return this;
  }
  utf8(s) {
    return this.push(Buffer.from(String(s), 'utf8'));
  }
  // Compact view of the written bytes (valid until the writer grows again;
  // callers consume it immediately via concat/crc/copy).
  buffer() {
    return this.buf.subarray(0, this.pos);
  }
}

export function section(type, payload) {
  const w = new Writer();
  w.u8(type).varint(payload.length).push(payload);
  return w.buffer();
}

export function encodeRootsPayload(roots) {
  const w = new Writer();
  w.varint(roots.length);
  for (const r of roots) {
    const name = Buffer.from(String(r.name), 'utf8');
    const type = Buffer.from(String(r.type), 'utf8');
    w.varint(name.length).push(name);
    w.varint(type.length).push(type);
    w.varint(r.target);
  }
  return w.buffer();
}

export function encodeObjectsPayload(objects) {
  const w = new Writer();
  w.varint(objects.length);
  for (const o of objects) {
    w.varint(o.id).varint(o.bytes ?? 0);
  }
  return w.buffer();
}

export function encodeEdgesPayload(edges) {
  const w = new Writer();
  w.varint(edges.length);
  for (const e of edges) {
    const [src, dst] = Array.isArray(e) ? e : [e.src, e.dst];
    w.varint(src).varint(dst);
  }
  return w.buffer();
}

// Wrap an already-encoded body into the full file container (CRC etc.).
// If compress is true the body is zlib-compressed; origLen is recorded.
export function wrapPackage(body, { compress = false } = {}) {
  const stored = compress ? zlib.deflateSync(body, { level: 9 }) : body;
  if (stored.length > 0xffffffff || body.length > 0xffffffff) {
    throw new HspFormatError('BAD_VALUE', 'section body too large for u32 length');
  }
  const h = new Writer();
  h.push(MAGIC);
  h.u16le(FORMAT_VERSION);
  h.u8(compress ? FLAG_COMPRESSED : 0);
  h.u8(0); // reserved
  h.u32le(stored.length);
  h.u32le(body.length);
  h.u32le(0); // reserved2
  const head = h.buffer();
  const preCrc = Buffer.concat([head, stored]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32LE(crc32(preCrc) >>> 0, 0);
  return Buffer.concat([preCrc, crc]);
}

// Canonical encoder for a semantic package description.
export function encodePackage(pkg, { compress = false } = {}) {
  const body = Buffer.concat([
    section(SECTION_ROOTS, encodeRootsPayload(pkg.roots ?? [])),
    section(SECTION_OBJECTS, encodeObjectsPayload(pkg.objects ?? [])),
    section(SECTION_EDGES, encodeEdgesPayload(pkg.edges ?? [])),
  ]);
  return wrapPackage(body, { compress });
}

// ---------- readers ----------

export class Reader {
  constructor(buf, where = 'body') {
    this.buf = buf;
    this.pos = 0;
    this.where = where;
  }
  get remaining() {
    return this.buf.length - this.pos;
  }
  u8() {
    if (this.pos + 1 > this.buf.length) {
      throw new HspFormatError('TRUNCATED', `truncated ${this.where}: expected byte at offset ${this.pos}`);
    }
    return this.buf[this.pos++];
  }
  u32le() {
    if (this.pos + 4 > this.buf.length) {
      throw new HspFormatError('TRUNCATED', `truncated ${this.where}: expected u32 at offset ${this.pos}`);
    }
    const v = this.buf.readUInt32LE(this.pos);
    this.pos += 4;
    return v;
  }
  varBig() {
    let result = 0n;
    for (let i = 0; i < 10; i++) {
      const b = this.u8();
      if (i === 9) {
        if ((b & 0x80) !== 0 || (b & 0xfe) !== 0) {
          throw new HspFormatError('BAD_VARINT', 'uvarint exceeds unsigned 64-bit range');
        }
        return result | (BigInt(b) << 63n);
      }
      result |= BigInt(b & 0x7f) << BigInt(7 * i);
      if ((b & 0x80) === 0) return result;
    }
    throw new HspFormatError('BAD_VARINT', 'uvarint has no terminator');
  }
  varNum(max) {
    const v = this.varBig();
    if (v > BigInt(max)) {
      throw new HspFormatError('TOO_LARGE', `value ${v} exceeds limit ${max}`);
    }
    return Number(v);
  }
  take(n, code = 'OUT_OF_BOUNDS') {
    if (!Number.isInteger(n) || n < 0 || this.pos + n > this.buf.length) {
      throw new HspFormatError(code, `${this.where}: length ${n} out of bounds at offset ${this.pos}`);
    }
    const slice = this.buf.subarray(this.pos, this.pos + n);
    this.pos += n;
    return slice;
  }
  utf8(n, field) {
    const raw = this.take(n, 'TRUNCATED');
    try {
      return UTF8_FATAL.decode(raw);
    } catch {
      throw new HspFormatError('BAD_UTF8', `${field} is not valid UTF-8`);
    }
  }
}

async function inflateGuarded(compressed, maxBytes) {
  return await new Promise((resolve, reject) => {
    const inflate = zlib.createInflate();
    const chunks = [];
    let total = 0;
    let settled = false;
    const fail = (code, reason) => {
      if (settled) return;
      settled = true;
      try { inflate.destroy(); } catch { /* ignore */ }
      reject(new HspFormatError(code, reason));
    };
    inflate.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        fail('DECOMPRESSION_LIMIT', `decompressed body exceeds limit of ${maxBytes} bytes`);
        return;
      }
      chunks.push(chunk);
    });
    inflate.on('error', (err) => {
      if (settled) return;
      reject(new HspFormatError('BAD_COMPRESSION', `zlib decompression failed: ${err.message}`));
    });
    inflate.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks, total));
    });
    inflate.end(compressed);
  });
}

// Parse and frame the three TLV sections, enforcing exact order/uniqueness
// and bounds. Returns a Map<sectionType, payload Buffer>.
export function extractSections(body) {
  const r = new Reader(body, 'body');
  const payloads = new Map();
  const order = [];

  while (r.remaining > 0) {
    const type = r.u8();
    if (type < SECTION_ROOTS || type > SECTION_EDGES) {
      throw new HspFormatError('BAD_SECTION', `unknown section type ${type} at body offset ${r.pos - 1}`);
    }
    if (payloads.has(type)) {
      throw new HspFormatError('BAD_SECTION', `section type ${type} appears more than once`);
    }
    const lenBig = r.varBig();
    if (lenBig > BigInt(body.length)) {
      throw new HspFormatError('OUT_OF_BOUNDS', `section payload length ${lenBig} exceeds body size`);
    }
    const len = Number(lenBig);
    const payload = r.take(len, 'OUT_OF_BOUNDS');
    payloads.set(type, payload);
    order.push(type);
  }

  if (order.length !== 3 || order[0] !== SECTION_ROOTS || order[1] !== SECTION_OBJECTS || order[2] !== SECTION_EDGES) {
    throw new HspFormatError('BAD_SECTION', 'body must contain exactly sections roots(1), objects(2), edges(3) in that order');
  }
  return payloads;
}

function parseBody(body, limits) {
  const payloads = extractSections(body);

  // ---- roots ----
  const rr = new Reader(payloads.get(SECTION_ROOTS), 'roots section');
  const rootCount = rr.varNum(limits.maxRoots);
  if (rootCount === 0) {
    throw new HspFormatError('EMPTY_ROOTS', 'package must contain at least one root');
  }
  const roots = [];
  const rootNames = new Set();
  for (let i = 0; i < rootCount; i++) {
    const nameLen = rr.varNum(limits.maxRootNameBytes);
    if (nameLen === 0) throw new HspFormatError('EMPTY_ROOT_NAME', `root #${i + 1} has an empty name`);
    const name = rr.utf8(nameLen, `root #${i + 1} name`);
    if (name.length === 0) throw new HspFormatError('EMPTY_ROOT_NAME', `root #${i + 1} name is empty`);
    const typeLen = rr.varNum(limits.maxRootTypeBytes);
    if (typeLen === 0) throw new HspFormatError('EMPTY_ROOT_TYPE', `root "${name}" has an empty type`);
    const type = rr.utf8(typeLen, `root "${name}" type`);
    const target = rr.varBig();
    if (target === 0n) throw new HspFormatError('BAD_ROOT_TARGET', `root "${name}" target id must be positive`);
    if (rootNames.has(name)) {
      throw new HspFormatError('DUPLICATE_ROOT_NAME', `duplicate root name "${name}"`);
    }
    rootNames.add(name);
    roots.push({ name, type, target });
  }
  if (rr.remaining !== 0) {
    throw new HspFormatError('TRAILING_BYTES', `roots section has ${rr.remaining} trailing byte(s)`);
  }

  // ---- objects ----
  const or = new Reader(payloads.get(SECTION_OBJECTS), 'objects section');
  const objectCount = or.varNum(limits.maxObjects);
  const objects = new Array(objectCount);
  const idSet = new Set();
  for (let i = 0; i < objectCount; i++) {
    const id = or.varBig();
    if (id === 0n) throw new HspFormatError('BAD_ID', `object #${i + 1} id must be a positive integer`);
    if (idSet.has(id)) throw new HspFormatError('DUPLICATE_ID', `duplicate object id ${id.toString()}`);
    idSet.add(id);
    const bytes = or.varBig();
    objects[i] = { id, bytes };
  }
  if (or.remaining !== 0) {
    throw new HspFormatError('TRAILING_BYTES', `objects section has ${or.remaining} trailing byte(s)`);
  }

  // ---- edges ----
  const er = new Reader(payloads.get(SECTION_EDGES), 'edges section');
  const edgeCount = er.varNum(limits.maxEdges);
  const edges = new Array(edgeCount);
  for (let i = 0; i < edgeCount; i++) {
    const src = er.varBig();
    const dst = er.varBig();
    if (!idSet.has(src)) {
      throw new HspFormatError('DANGLING_EDGE', `edge #${i + 1} source id ${src.toString()} is not an object`);
    }
    if (!idSet.has(dst)) {
      throw new HspFormatError('DANGLING_EDGE', `edge #${i + 1} destination id ${dst.toString()} is not an object`);
    }
    edges[i] = { src, dst };
  }
  if (er.remaining !== 0) {
    throw new HspFormatError('TRAILING_BYTES', `edges section has ${er.remaining} trailing byte(s)`);
  }

  // ---- root targets ----
  for (const root of roots) {
    if (!idSet.has(root.target)) {
      throw new HspFormatError('DANGLING_ROOT', `root "${root.name}" targets missing object id ${root.target.toString()}`);
    }
  }

  return { roots, objects, edges };
}

// Validate the file container (magic/header/length/CRC) and return the
// uncompressed body plus resolved limits. Shared by decodePackage and the
// compact typed-array load path used by the running service.
export async function parseContainer(buf, options = {}) {
  const limits = { ...DEFAULT_LIMITS, ...options };
  if (!Buffer.isBuffer(buf) || buf.length === 0) {
    throw new HspFormatError('EMPTY_PACKAGE', 'package body is empty');
  }
  if (buf.length < HEADER_LEN) {
    throw new HspFormatError('TRUNCATED', `file is ${buf.length} byte(s), header needs ${HEADER_LEN}`);
  }
  if (!buf.subarray(0, MAGIC.length).equals(MAGIC)) {
    throw new HspFormatError('BAD_MAGIC', 'bad magic: expected HSPK-V1 package signature');
  }
  const version = buf.readUInt16LE(8);
  if (version !== FORMAT_VERSION) {
    throw new HspFormatError('BAD_VERSION', `unsupported format version ${version}`);
  }
  const flags = buf[10];
  const reserved = buf[11];
  if ((flags & ~FLAG_COMPRESSED) !== 0 || reserved !== 0) {
    throw new HspFormatError('BAD_FLAGS', `unsupported header flags 0x${flags.toString(16)} / reserved ${reserved}`);
  }
  const bodyLen = buf.readUInt32LE(12);
  const origLen = buf.readUInt32LE(16);
  // offset 20 reserved2 is zero-checked implicitly? check it:
  if (buf.readUInt32LE(20) !== 0) {
    throw new HspFormatError('BAD_FLAGS', 'reserved header field at offset 20 must be zero');
  }

  const expectedLen = HEADER_LEN + bodyLen + CRC_LEN;
  if (buf.length < expectedLen) {
    throw new HspFormatError('TRUNCATED', `file truncated: have ${buf.length} bytes, need ${expectedLen}`);
  }
  if (buf.length > expectedLen) {
    throw new HspFormatError('TRAILING_BYTES', `file has ${buf.length - expectedLen} trailing byte(s) after checksum`);
  }

  const crcStored = buf.readUInt32LE(HEADER_LEN + bodyLen);
  const crcActual = crc32(buf.subarray(0, HEADER_LEN + bodyLen));
  if (crcStored !== crcActual) {
    throw new HspFormatError('CHECKSUM_MISMATCH', 'CRC32 checksum mismatch: package is corrupted or tampered');
  }

  const storedBody = buf.subarray(HEADER_LEN, HEADER_LEN + bodyLen);
  let body;
  if ((flags & FLAG_COMPRESSED) !== 0) {
    if (origLen > limits.maxDecompressedBytes) {
      throw new HspFormatError('DECOMPRESSION_LIMIT', `declared uncompressed size ${origLen} exceeds limit ${limits.maxDecompressedBytes}`);
    }
    body = await inflateGuarded(storedBody, limits.maxDecompressedBytes);
    if (body.length !== origLen) {
      throw new HspFormatError('BAD_COMPRESSION', `decompressed length ${body.length} does not match header orig_len ${origLen}`);
    }
  } else {
    if (origLen !== bodyLen) {
      throw new HspFormatError('BAD_HEADER', `orig_len ${origLen} does not match body_len ${bodyLen} for uncompressed body`);
    }
    body = storedBody;
  }
  if (body.length > limits.maxDecompressedBytes) {
    throw new HspFormatError('DECOMPRESSION_LIMIT', `decompressed body ${body.length} exceeds limit ${limits.maxDecompressedBytes}`);
  }
  return { body, limits };
}

// Strictly decode and validate a complete package into plain BigInt records.
// Throws HspFormatError with a stable machine-readable `code` and reason.
export async function decodePackage(buf, options = {}) {
  const { body, limits } = await parseContainer(buf, options);
  return parseBody(body, limits);
}
