// Generates every fixture shipped with the project:
//   samples/good/big-150k.hsp             150,000 objects: long cycle +
//                                         multi-root shared chain + isolated ring
//   samples/good/big-150k.zlib.hsp        same package, zlib-compressed
//   samples/good/share-sub-1000.hsp       root "share-a" reachable subpackage
//                                         (exactly 1000 objects, <= 128 KiB)
//   samples/good/tiny-cycle.hsp
//   samples/good/multi-share.hsp
//   samples/good/isolated-ring.hsp
//   samples/bad/*.hsp + manifest.json     every 422 class the server must reject
//
// Budget invariants (asserted here and by scripts/selfcheck.mjs):
//   big package <= 4 MiB ; 1000-object subpackage <= 128 KiB.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  encodePackage,
  decodePackage,
  wrapPackage,
  encodeVarint,
  Writer,
  SECTION_ROOTS,
  SECTION_OBJECTS,
  SECTION_EDGES,
  HspFormatError,
} from '../src/hsp/format.js';
import { crc32 } from '../src/hsp/crc.js';
import { graphFromDecoded } from '../src/hsp/graph.js';

const here = path.dirname(fileURLToPath(import.meta.url));
export const WORKSPACE_ROOT = path.resolve(here, '..');

const MIB = 1024 * 1024;
const KIB = 1024;

// Deterministic per-object byte size in [1, 97].
export function sizeOf(id) {
  return ((id * 31 + 7) % 97) + 1;
}

// ---- the 150k-object composite fixture -------------------------------------
//
// Component A (ids 1..100000): root "main-cycle" -> 1; a directed chain
//   1 -> 2 -> ... -> 100000 plus back edge 100000 -> 1 (one big cycle).
// Component B (ids 100001..101001, 1001 objects): two roots share a merge:
//   share-a -> 100001 (A0), share-b -> 100002 (B0);
//   100001 -> 100003 (M), 100002 -> 100003;
//   chain 100003 -> 100004 -> ... -> 101001 (999 nodes 100003..101001).
//   Root share-a reaches exactly {100001} + 999 chain nodes = 1000 objects.
// Component C (ids 101002..150000, 48999 objects): an isolated ring with no
//   root pointing into it: i -> i+1, 150000 -> 101002.

export function buildBigSpec() {
  const objects = [];
  for (let id = 1; id <= 150000; id++) objects.push({ id, bytes: sizeOf(id) });

  const edges = [];
  // A: chain + closing back edge
  for (let id = 1; id < 100000; id++) edges.push([id, id + 1]);
  edges.push([100000, 1]);
  // B: two merge edges + chain
  edges.push([100001, 100003]);
  edges.push([100002, 100003]);
  for (let id = 100003; id < 101001; id++) edges.push([id, id + 1]);
  // C: isolated ring
  for (let id = 101002; id < 150000; id++) edges.push([id, id + 1]);
  edges.push([150000, 101002]);

  const roots = [
    { name: 'main-cycle', type: 'global', target: 1 },
    { name: 'share-a', type: 'global', target: 100001 },
    { name: 'share-b', type: 'heap-root', target: 100002 },
  ];
  return { roots, objects, edges };
}

function buildSmallSpecs() {
  const tinyCycle = {
    roots: [{ name: 'root', type: 'global', target: 1 }],
    objects: [
      { id: 1, bytes: 10 }, { id: 2, bytes: 20 }, { id: 3, bytes: 30 },
      { id: 4, bytes: 40 }, { id: 5, bytes: 50 }, { id: 6, bytes: 60 },
    ],
    edges: [[1, 2], [2, 3], [3, 4], [4, 5], [5, 6], [6, 2]],
  };

  const multiShare = {
    roots: [
      { name: 'a', type: 'global', target: 1 },
      { name: 'b', type: 'global', target: 2 },
    ],
    objects: [
      { id: 1, bytes: 11 }, { id: 2, bytes: 22 }, { id: 3, bytes: 33 },
      { id: 4, bytes: 44 }, { id: 5, bytes: 55 },
    ],
    edges: [[1, 3], [2, 3], [3, 4], [4, 5], [5, 3]], // 3->4->5->3 cycle shared
  };

  const isolatedRing = {
    roots: [{ name: 'anchor', type: 'global', target: 100 }],
    objects: [
      { id: 100, bytes: 7 },
      ...Array.from({ length: 8 }, (_, i) => ({ id: i + 1, bytes: 100 + i })),
    ],
    edges: [
      [1, 2], [2, 3], [3, 4], [4, 5], [5, 6], [6, 7], [7, 8], [8, 1],
    ],
  };
  return { tinyCycle, multiShare, isolatedRing };
}

// ---- low-level bad-package builders ----------------------------------------

function rawSection(type, payload) {
  const w = new Writer();
  w.u8(type).varint(payload.length).push(payload);
  return w.buffer();
}

function patchCrc(buf) {
  const crc = crc32(buf.subarray(0, buf.length - 4));
  buf.writeUInt32LE(crc >>> 0, buf.length - 4);
  return buf;
}

function tinyValidPackage() {
  return encodePackage({
    roots: [{ name: 'r', type: 'global', target: 1 }],
    objects: [{ id: 1, bytes: 10 }],
    edges: [],
  });
}

function buildBadCases() {
  /** @type {Array<{file:string, buf:Buffer, code:string, note:string}>} */
  const cases = [];
  const add = (file, buf, code, note) => cases.push({ file, buf, code, note });

  // Wrong magic.
  {
    const b = Buffer.from(tinyValidPackage());
    Buffer.from('NOT-MAGIC').copy(b, 0);
    add('bad-magic.hsp', b, 'BAD_MAGIC', 'first 8 bytes are not the HSPK magic');
  }
  // Header shorter than 24 bytes.
  add('bad-short-header.hsp', Buffer.concat([Buffer.from([0x48, 0x53, 0x50, 0x4b, 0x2d, 0x56, 0x31, 0x00]), Buffer.from([1, 0])]),
    'TRUNCATED', 'only 10 header bytes present');
  // Truncated file (tail removed).
  {
    const b = tinyValidPackage();
    add('bad-truncated.hsp', b.subarray(0, Math.max(24, b.length - 30)), 'TRUNCATED', 'file cut before declared end + checksum');
  }
  // Trailing bytes after checksum.
  add('bad-trailing.hsp', Buffer.concat([tinyValidPackage(), Buffer.from([0xde, 0xad, 0xbe, 0xef])]),
    'TRAILING_BYTES', 'four extra bytes after the CRC');
  // Checksum mismatch (flip a body byte, keep old CRC).
  {
    const b = Buffer.from(tinyValidPackage());
    b[30] ^= 0xff;
    add('bad-checksum.hsp', b, 'CHECKSUM_MISMATCH', 'body byte flipped without recomputing CRC');
  }
  // Invalid UTF-8 in root name.
  {
    const rp = new Writer();
    rp.varint(1).varint(2).push(Buffer.from([0xff, 0xfe])); // bad UTF-8 name
    rp.varint(1).utf8('t').varint(1); // type "t", target 1
    const op = new Writer();
    op.varint(1).varint(1).varint(1); // one object id=1 bytes=1
    const ep = new Writer();
    ep.varint(0);
    const body = Buffer.concat([
      rawSection(SECTION_ROOTS, rp.buffer()),
      rawSection(SECTION_OBJECTS, op.buffer()),
      rawSection(SECTION_EDGES, ep.buffer()),
    ]);
    add('bad-utf8.hsp', wrapPackage(body), 'BAD_UTF8', 'root name contains 0xff 0xfe');
  }
  // Empty root name.
  {
    const spec = {
      roots: [{ name: '', type: 't', target: 1 }],
      objects: [{ id: 1, bytes: 1 }],
      edges: [],
    };
    add('bad-empty-root-name.hsp', encodePackage(spec), 'EMPTY_ROOT_NAME', 'root name length zero');
  }
  // Duplicate root names.
  {
    const spec = {
      roots: [
        { name: 'dup', type: 't', target: 1 },
        { name: 'dup', type: 't', target: 2 },
      ],
      objects: [{ id: 1, bytes: 1 }, { id: 2, bytes: 2 }],
      edges: [],
    };
    add('bad-duplicate-root-name.hsp', encodePackage(spec), 'DUPLICATE_ROOT_NAME', 'two roots share the name "dup"');
  }
  // Duplicate object id.
  {
    const spec = {
      roots: [{ name: 'r', type: 't', target: 1 }],
      objects: [{ id: 1, bytes: 1 }, { id: 1, bytes: 2 }],
      edges: [],
    };
    add('bad-duplicate-id.hsp', encodePackage(spec), 'DUPLICATE_ID', 'object id 1 appears twice');
  }
  // Dangling edge destination.
  {
    const spec = {
      roots: [{ name: 'r', type: 't', target: 1 }],
      objects: [{ id: 1, bytes: 10 }],
      edges: [[1, 999]],
    };
    add('bad-dangling-edge.hsp', encodePackage(spec), 'DANGLING_EDGE', 'edge references missing object 999');
  }
  // Dangling root target.
  {
    const spec = {
      roots: [{ name: 'r', type: 't', target: 777 }],
      objects: [{ id: 1, bytes: 10 }],
      edges: [],
    };
    add('bad-dangling-root.hsp', encodePackage(spec), 'DANGLING_ROOT', 'root targets missing object 777');
  }
  // Reserved/unknown flags with valid CRC: patch flags then recompute CRC.
  {
    const spec = {
      roots: [{ name: 'r', type: 't', target: 1 }],
      objects: [{ id: 1, bytes: 1 }],
      edges: [],
    };
    const good = encodePackage(spec);
    good[10] = 0x02; // reserved flag bit
    patchCrc(good);
    add('bad-bad-flags.hsp', good, 'BAD_FLAGS', 'flags byte 0x02 uses a reserved bit with valid CRC');
  }
  // Section payload length overruns the body.
  {
    const fakeRootPayload = Buffer.from([0x01, 0x02, 0x03, 0x04]); // count=1 then junk
    const body = new Writer();
    body.u8(SECTION_ROOTS).varint(100).push(fakeRootPayload); // claims 100, gives 4
    add('bad-oob-section.hsp', wrapPackage(body.buffer()), 'OUT_OF_BOUNDS', 'section payload_len=100 exceeds body');
  }
  // Unterminated / overflowing varint in objects section.
  {
    const rp = new Writer();
    rp.varint(1).varint(1).utf8('r').varint(1).utf8('t').varint(1);
    const op = new Writer();
    op.varint(1); // one object
    op.push(Buffer.from([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff])); // 10 continuation bytes
    const ep = new Writer();
    ep.varint(0);
    const body = Buffer.concat([
      rawSection(SECTION_ROOTS, rp.buffer()),
      rawSection(SECTION_OBJECTS, op.buffer()),
      rawSection(SECTION_EDGES, ep.buffer()),
    ]);
    add('bad-varint.hsp', wrapPackage(body), 'BAD_VARINT', 'object id varint overflows u64');
  }
  // Decompression bomb: 40 MiB of zeros deflate to a tiny file; the
  // service caps decompressed bodies at 32 MiB.
  {
    const bombBody = Buffer.alloc(40 * MIB, 0x5a);
    const bomb = wrapPackage(bombBody, { compress: true });
    add('bad-decompress-bomb.hsp', bomb, 'DECOMPRESSION_LIMIT', 'compressed payload expands to 40 MiB (> 32 MiB cap)');
  }
  // Zero-byte file (HTTP replay sends an empty body -> EMPTY_BODY).
  add('bad-empty-file.hsp', Buffer.alloc(0), 'EMPTY_BODY', 'zero-length upload');
  // Random garbage with wrong magic.
  add('bad-garbage.hsp', Buffer.from(Array.from({ length: 128 }, (_, i) => (i * 37 + 11) & 0xff)),
    'BAD_MAGIC', 'random bytes');

  return cases;
}

export async function generateAllSamples(samplesDir = path.join(WORKSPACE_ROOT, 'samples')) {
  const goodDir = path.join(samplesDir, 'good');
  const badDir = path.join(samplesDir, 'bad');
  fs.mkdirSync(goodDir, { recursive: true });
  fs.mkdirSync(badDir, { recursive: true });

  const report = { generatedAt: new Date().toISOString(), files: [], budgets: {} };
  const write = (file, buf) => {
    const p = path.join(samplesDir, file);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, buf);
    report.files.push({ file, bytes: buf.length });
    console.log(`  ${file}  ${buf.length} bytes`);
  };

  console.log('Generating good samples...');
  const bigSpec = buildBigSpec();
  const bigBuf = encodePackage(bigSpec);
  write(path.join('good', 'big-150k.hsp'), bigBuf);
  const bigZ = encodePackage(bigSpec, { compress: true });
  write(path.join('good', 'big-150k.zlib.hsp'), bigZ);

  // Root subpackage via the exact server code path (decode -> graph -> export).
  const decodedBig = await decodePackage(bigBuf);
  const bigGraph = graphFromDecoded(decodedBig);
  const sharePos = bigGraph.rootIndexByName('share-a');
  if (sharePos === -1) throw new Error('share-a root missing');
  const subBuf = bigGraph.exportSubpackage(sharePos);
  write(path.join('good', 'share-sub-1000.hsp'), subBuf);
  const subDecoded = await decodePackage(subBuf);
  if (subDecoded.objects.length !== 1000) {
    throw new Error(`share subpackage has ${subDecoded.objects.length} objects, expected 1000`);
  }

  const smalls = buildSmallSpecs();
  write(path.join('good', 'tiny-cycle.hsp'), encodePackage(smalls.tinyCycle));
  write(path.join('good', 'multi-share.hsp'), encodePackage(smalls.multiShare));
  write(path.join('good', 'isolated-ring.hsp'), encodePackage(smalls.isolatedRing));

  console.log('Generating bad packages...');
  const badCases = buildBadCases();
  const manifest = {
    format: 'HSPK/1',
    generatedAt: new Date().toISOString(),
    note: 'Each file must be rejected with HTTP 422 and the listed code when uploaded to PUT /api/snapshots/{name}.',
    cases: [],
  };
  for (const c of badCases) {
    write(path.join('bad', c.file), c.buf);
    manifest.cases.push({ file: `bad/${c.file}`, expect_status: 422, expect_code: c.code, note: c.note, bytes: c.buf.length });
  }
  fs.writeFileSync(path.join(samplesDir, 'bad', 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  report.files.push({ file: 'bad/manifest.json', bytes: fs.statSync(path.join(badDir, 'manifest.json')).size });

  // ---- budget assertions ----
  const bigPath = path.join(goodDir, 'big-150k.hsp');
  const subPath = path.join(goodDir, 'share-sub-1000.hsp');
  const bigSize = fs.statSync(bigPath).size;
  const subSize = fs.statSync(subPath).size;
  report.budgets = {
    big_150k_max_4MiB: bigSize <= 4 * MIB,
    big_150k_bytes: bigSize,
    share_sub_1000_max_128KiB: subSize <= 128 * KIB,
    share_sub_1000_bytes: subSize,
    share_sub_objects: subDecoded.objects.length,
  };
  if (!report.budgets.big_150k_max_4MiB) throw new Error(`big sample ${bigSize} exceeds 4 MiB`);
  if (!report.budgets.share_sub_1000_max_128KiB) throw new Error(`subpackage ${subSize} exceeds 128 KiB`);

  let total = 0;
  for (const f of report.files) total += f.bytes;
  report.totalSamplesBytes = total;
  fs.writeFileSync(path.join(samplesDir, 'generator-report.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(`Budgets: big=${bigSize}B (<= ${4 * MIB}): ${report.budgets.big_150k_max_4MiB}; ` +
    `sub1000=${subSize}B (<= ${128 * KIB}): ${report.budgets.share_sub_1000_max_128KiB}; total samples=${total}B`);
  return report;
}

// Run directly.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const outArg = process.argv.includes('--out') ? process.argv[process.argv.indexOf('--out') + 1] : null;
  generateAllSamples(outArg ? path.resolve(outArg) : undefined)
    .then(() => console.log('sample generation complete'))
    .catch((err) => { console.error(err); process.exit(1); });
}
