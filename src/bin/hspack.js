#!/usr/bin/env node
// hspack — command line tool for HSPK/1 heap snapshot packages.
//
// Usage:
//   node src/bin/hspack.js encode <spec.json> <out.hsp> [--compress]
//       spec.json: { "roots":[{"name":"r","type":"global","target":1}],
//                    "objects":[{"id":1,"bytes":10}],
//                    "edges":[[1,2]] }
//   node src/bin/hspack.js decode <file.hsp> [out.json]
//   node src/bin/hspack.js inspect <file.hsp>
//   node src/bin/hspack.js gen-samples <samplesDir>

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodePackage, decodePackage } from '../hsp/format.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function usage() {
  console.error(`hspack — HSPK/1 package tool

Usage:
  hspack encode <spec.json> <out.hsp> [--compress]
  hspack decode <file.hsp> [out.json]
  hspack inspect <file.hsp>
  hspack gen-samples <samplesDir>
`);
  process.exit(2);
}

const [cmd, ...args] = process.argv.slice(2);

if (cmd === 'encode') {
  const [specPath, outPath, ...flags] = args;
  if (!specPath || !outPath) usage();
  const spec = JSON.parse(fs.readFileSync(specPath, 'utf8'));
  const buf = encodePackage(spec, { compress: flags.includes('--compress') });
  fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
  fs.writeFileSync(outPath, buf);
  console.log(`wrote ${outPath} (${buf.length} bytes, ${flags.includes('--compress') ? 'compressed' : 'uncompressed'})`);
} else if (cmd === 'decode') {
  const [inPath, outPath] = args;
  if (!inPath) usage();
  const buf = fs.readFileSync(inPath);
  const decoded = await decodePackage(buf);
  const json = JSON.stringify(decoded, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2);
  if (outPath) {
    fs.writeFileSync(outPath, json);
    console.log(`wrote ${outPath}`);
  } else {
    console.log(json);
  }
} else if (cmd === 'inspect') {
  const [inPath] = args;
  if (!inPath) usage();
  const buf = fs.readFileSync(inPath);
  const d = await decodePackage(buf);
  console.log(`file: ${inPath} (${buf.length} bytes)`);
  console.log(`roots: ${d.roots.length}`);
  for (const r of d.roots) console.log(`  - ${r.name} [${r.type}] -> ${r.target}`);
  console.log(`objects: ${d.objects.length}`);
  console.log(`edges: ${d.edges.length}`);
  const bytes = d.objects.reduce((a, o) => a + o.bytes, 0n);
  console.log(`total object bytes: ${bytes}`);
} else if (cmd === 'gen-samples') {
  const [dir] = args;
  if (!dir) usage();
  const { generateAllSamples } = await import('../../scripts/gen-samples.mjs');
  await generateAllSamples(dir, root);
} else {
  usage();
}
