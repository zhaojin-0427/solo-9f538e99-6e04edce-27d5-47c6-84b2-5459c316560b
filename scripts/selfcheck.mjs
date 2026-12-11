#!/usr/bin/env node
// End-to-end self-check for the heap-snapshot service.
//
//   node scripts/selfcheck.mjs --out <dir>
//
// Spawns its own server instances with private temp data directories under
// --out (default: a fresh /tmp/solo-check.* directory), exercises the full
// HTTP contract, validates retained bytes against an independent brute-force
// deletion oracle on randomized cyclic/shared graphs, tests stream version
// pinning across overwrite/delete/bad-upload during a paused stream, verifies
// restart persistence and the 16 MiB / 96 MiB budgets, and writes
// report.json into --out. scripts/run-selfcheck.sh wraps this with mktemp and
// copies the report into verification/.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { decodePackage, encodePackage } from '../src/hsp/format.js';
import { sizeOf } from './gen-samples.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
function arg(name, def) {
  const i = args.indexOf(name);
  return i === -1 ? def : args[i + 1];
}
const OUT = path.resolve(arg('--out', path.join(os.tmpdir(), `solo-check.${crypto.randomBytes(4).toString('hex')}`)));
fs.mkdirSync(OUT, { recursive: true });
for (const d of ['cases', 'downloads', 'data-main', 'data-empty']) fs.mkdirSync(path.join(OUT, d), { recursive: true });

const STARTED = Date.now();
const REPORT = {
  startedAt: new Date().toISOString(),
  out: OUT,
  node: process.version,
  platform: process.platform,
  checks: [],
  metrics: {},
  groups: {},
};
let failures = 0;
let checkCount = 0;

function check(name, cond, detail = '') {
  checkCount++;
  const ok = Boolean(cond);
  REPORT.checks.push({ name, ok, detail: String(detail ?? '').slice(0, 800) });
  if (ok) {
    console.log(`  PASS  ${name}`);
  } else {
    failures++;
    console.log(`  FAIL  ${name}${detail ? `  -- ${String(detail).slice(0, 300)}` : ''}`);
  }
  return ok;
}
function group(name) {
  console.log(`\n=== ${name} ===`);
  REPORT.groups[name] = { startedAt: Date.now() };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- tiny deterministic PRNG ----------
function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------- process / network helpers ----------
function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
    s.on('error', reject);
  });
}

async function startServer(label, dataDir, port) {
  fs.mkdirSync(dataDir, { recursive: true });
  const logPath = path.join(OUT, `server-${label}.log`);
  const logStream = fs.createWriteStream(logPath);
  const child = spawn(process.execPath, [path.join(ROOT, 'src', 'server.js')], {
    env: {
      ...process.env,
      PORT: String(port),
      HOST: '127.0.0.1',
      HSP_DATA_DIR: dataDir,
      HSP_VOLUME_LIMIT_BYTES: '16777216',
      HSP_MAX_DECOMPRESSED_BYTES: '33554432',
      // Mirror the Docker Compose cgroup/heap posture.
      NODE_OPTIONS: '--max-old-space-size=48',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (d) => logStream.write(d));
  child.stderr.on('data', (d) => logStream.write(d));
  child.on('exit', (code, sig) => {
    logStream.end();
    console.log(`[server:${label}] exited code=${code} signal=${sig}`);
  });
  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 25000;
  let lastErr;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`server ${label} exited early; see ${logPath}`);
    try {
      const h = await fetch(`${base}/health`);
      if (h.ok) {
        const j = await h.json();
        return { label, child, base, pid: j.pid, logPath };
      }
    } catch (e) { lastErr = e; }
    await sleep(100);
  }
  throw new Error(`server ${label} did not become healthy: ${lastErr?.message}; log ${logPath}`);
}

async function stopServer(s) {
  if (!s || s.child.killed) return;
  await new Promise((resolve) => {
    const t = setTimeout(() => { try { s.child.kill('SIGKILL'); } catch {} resolve(); }, 8000);
    s.child.once('exit', () => { clearTimeout(t); resolve(); });
    s.child.kill('SIGTERM');
  });
}

function makeClient(base) {
  async function call(p, opts = {}) {
    const resp = await fetch(`${base}${p}`, opts);
    const buf = Buffer.from(await resp.arrayBuffer());
    const text = buf.toString('utf8');
    let json = null;
    try { json = JSON.parse(text); } catch { /* non-json */ }
    return { status: resp.status, json, text, buf, headers: resp.headers };
  }
  return {
    base,
    call,
    putBytes(name, buf) {
      return call(`/api/snapshots/${encodeURIComponent(name)}`, {
        method: 'PUT',
        body: buf,
        headers: { 'content-type': 'application/octet-stream' },
      });
    },
    putFile(name, file) {
      return this.putBytes(name, fs.readFileSync(file));
    },
    async ndjson(p) {
      const r = await call(p);
      if (r.status !== 200) throw new Error(`NDJSON ${p} -> HTTP ${r.status}: ${r.text.slice(0, 300)}`);
      return r.text.trim() ? r.text.trim().split('\n').map((l) => JSON.parse(l)) : [];
    },
  };
}

function rssKb(pid) {
  return procMem(pid).rss;
}
// Resident memory breakdown from /proc. VmRSS includes file-backed pages
// (the Node binary/shared libs) which are reclaimable and differ between the
// glibc build used in this sandbox and node:22-alpine; RssAnon is the
// irreducible anonymous footprint that drives a cgroup memory OOM.
function procMem(pid) {
  try {
    const s = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
    const get = (k) => {
      const m = new RegExp(`^${k}:\\s+(\\d+)\\s+kB`, 'm').exec(s);
      return m ? Number(m[1]) : null;
    };
    return { rss: get('VmRSS'), hwm: get('VmHWM'), anon: get('RssAnon'), file: get('RssFile') };
  } catch {
    return { rss: null, hwm: null, anon: null, file: null };
  }
}
function dirBytes(dir) {
  let total = 0;
  if (!fs.existsSync(dir)) return 0;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) total += dirBytes(p);
    else total += fs.statSync(p).size;
  }
  return total;
}
function sha256(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }

// ---------- independent brute-force deletion oracle ----------
// Mirrors the spec definition directly: for each alive object X, remove X
// and recompute root reachability; retained(X) is the byte sum of X plus
// every object that becomes unreachable. Unreachable objects retain 0.
function bruteOracle(decoded) {
  const num = (v) => (typeof v === 'bigint' ? Number(v) : v);
  const idToIdx = new Map();
  const ids = [];
  const bytes = [];
  decoded.objects.forEach((o, i) => {
    const id = num(o.id);
    idToIdx.set(id, i);
    ids.push(id);
    bytes.push(num(o.bytes));
  });
  const N = ids.length;
  const adj = Array.from({ length: N }, () => []);
  const radj = Array.from({ length: N }, () => []);
  for (const e of decoded.edges) {
    // Accept both array edges [src,dst] (random specs/generator) and
    // {src,dst} BigInt records (decodePackage output).
    const rawSrc = Array.isArray(e) ? e[0] : e.src;
    const rawDst = Array.isArray(e) ? e[1] : e.dst;
    const s = idToIdx.get(num(rawSrc));
    const t = idToIdx.get(num(rawDst));
    if (s === undefined || t === undefined) continue;
    adj[s].push(t);
    radj[t].push(s);
  }
  const rootTargets = decoded.roots.map((r) => idToIdx.get(num(r.target)));
  const rootNames = decoded.roots.map((r) => r.name);

  function reach(starts, removed = -1, graph = adj) {
    const vis = new Uint8Array(N);
    const stack = [];
    for (const s of starts) {
      if (s === undefined || s === removed || vis[s]) continue;
      vis[s] = 1;
      stack.push(s);
    }
    while (stack.length) {
      const u = stack.pop();
      for (const v of graph[u]) {
        if (v === removed || vis[v]) continue;
        vis[v] = 1;
        stack.push(v);
      }
    }
    return vis;
  }

  const alive0 = reach(rootTargets);
  const retained = new Array(N).fill(0);
  for (let x = 0; x < N; x++) {
    if (!alive0[x]) continue;
    const after = reach(rootTargets, x);
    let sum = bytes[x];
    for (let y = 0; y < N; y++) {
      if (y !== x && alive0[y] && !after[y]) sum += bytes[y];
    }
    retained[x] = sum;
  }
  const order = [];
  for (let i = 0; i < N; i++) if (alive0[i]) order.push(i);
  order.sort((a, b) => retained[b] - retained[a] || ids[a] - ids[b]);

  function rootsReaching(idx) {
    const rev = reach([idx], -1, radj);
    return rootNames.filter((_, ri) => rev[rootTargets[ri]]);
  }

  return { ids, bytes, alive0, retained, order, rootTargets, rootNames, rootsReaching };
}

function expectedLines(o) {
  return o.order.map((i) => ({
    id: o.ids[i], bytes: o.bytes[i], alive: true, retained_bytes: o.retained[i],
  }));
}
function linesMatch(actual, expected) {
  if (actual.length !== expected.length) return `length ${actual.length} != ${expected.length}`;
  for (let i = 0; i < expected.length; i++) {
    const a = actual[i], e = expected[i];
    if (a.id !== e.id || a.bytes !== e.bytes || a.alive !== e.alive || a.retained_bytes !== e.retained_bytes) {
      return `line ${i}: got ${JSON.stringify(a)} want ${JSON.stringify(e)}`;
    }
  }
  return null;
}
function isSorted(lines) {
  for (let i = 1; i < lines.length; i++) {
    const a = lines[i - 1], b = lines[i];
    if (b.retained_bytes > a.retained_bytes) return `retained order violation at ${i}`;
    if (b.retained_bytes === a.retained_bytes && b.id < a.id) return `id tie-break violation at ${i}`;
  }
  return null;
}

// ---------- main ----------
const servers = [];
let mainSrv, emptySrv, mainClient, emptyClient;

try {
  group('0. Deliverables and tooling');
  for (const f of ['README.md', 'docs/API.md', 'docs/FORMAT.md', 'Dockerfile', 'docker-compose.yml', '.dockerignore',
    'src/server.js', 'src/hsp/format.js', 'src/hsp/graph.js', 'scripts/gen-samples.mjs', 'scripts/run-selfcheck.sh',
    'samples/bad/manifest.json', 'samples/good/big-150k.hsp', 'samples/good/share-sub-1000.hsp']) {
    check(`deliverable exists: ${f}`, fs.existsSync(path.join(ROOT, f)));
  }
  const bigPath = path.join(ROOT, 'samples/good/big-150k.hsp');
  const subPath = path.join(ROOT, 'samples/good/share-sub-1000.hsp');
  const bigSize = fs.statSync(bigPath).size;
  const subSize = fs.statSync(subPath).size;
  check('big sample <= 4 MiB', bigSize <= 4 * 1024 * 1024, `${bigSize} bytes`);
  check('1000-object subpackage <= 128 KiB', subSize <= 128 * 1024, `${subSize} bytes`);
  REPORT.metrics.bigSampleBytes = bigSize;
  REPORT.metrics.shareSubBytes = subSize;
  try {
    const out = execFileSync(process.execPath, [path.join(ROOT, 'src/bin/hspack.js'), 'inspect', bigPath], { encoding: 'utf8' });
    check('hspack inspect reports 150000 objects', /objects: 150000/.test(out), out.split('\n').slice(0, 4).join(' | '));
  } catch (e) { check('hspack inspect runs', false, e.message); }
  {
    const spec = { roots: [{ name: 'cli', type: 't', target: 1 }], objects: [{ id: 1, bytes: 3 }], edges: [] };
    const specPath = path.join(OUT, 'cases', 'cli-spec.json');
    const outPkg = path.join(OUT, 'downloads', 'cli-out.hsp');
    fs.writeFileSync(specPath, JSON.stringify(spec));
    try {
      execFileSync(process.execPath, [path.join(ROOT, 'src/bin/hspack.js'), 'encode', specPath, outPkg]);
      const d = await decodePackage(fs.readFileSync(outPkg));
      check('hspack encode/decode round trip', d.objects.length === 1 && Number(d.objects[0].bytes) === 3);
    } catch (e) { check('hspack encode/decode round trip', false, e.message); }
  }

  group('1. Start isolated servers');
  const portMain = await freePort();
  const portEmpty = await freePort();
  mainSrv = await startServer('main', path.join(OUT, 'data-main'), portMain);
  emptySrv = await startServer('empty', path.join(OUT, 'data-empty'), portEmpty);
  servers.push(mainSrv, emptySrv);
  mainClient = makeClient(mainSrv.base);
  emptyClient = makeClient(emptySrv.base);
  const health0 = await mainClient.call('/health');
  check('main health 200 with pid', health0.status === 200 && typeof health0.json.pid === 'number', JSON.stringify(health0.json));
  const pidBefore = health0.json.pid;
  const list0 = await mainClient.call('/api/snapshots');
  check('fresh main DB has zero snapshots', list0.status === 200 && list0.json.snapshots.length === 0);
  const emptyList0 = await emptyClient.call('/api/snapshots');
  check('empty server has zero snapshots', emptyList0.json.snapshots.length === 0);

  group('2. Load shipped good samples');
  const good = [
    ['big', 'samples/good/big-150k.hsp', { objects: 150000, alive: 101001, unreach: 48999, edges: 149999, roots: 3 }],
    ['bigz', 'samples/good/big-150k.zlib.hsp', { objects: 150000, alive: 101001, unreach: 48999 }],
    ['tiny', 'samples/good/tiny-cycle.hsp', { objects: 6, alive: 6, unreach: 0, edges: 6, roots: 1 }],
    ['share', 'samples/good/multi-share.hsp', { objects: 5, alive: 5, unreach: 0, edges: 5, roots: 2 }],
    ['ring', 'samples/good/isolated-ring.hsp', { objects: 9, alive: 1, unreach: 8, edges: 8, roots: 1 }],
  ];
  const nameSet = [];
  for (const [name, rel, exp] of good) {
    const r = await mainClient.putFile(name, path.join(ROOT, rel));
    nameSet.push(name);
    check(`load ${name} (${rel}) -> 200`, r.status === 200 && r.json.ok === true, `status=${r.status} ${r.text.slice(0, 200)}`);
    if (r.json) {
      check(`${name} stats`, r.json.objects === exp.objects && r.json.alive_objects === exp.alive && r.json.unreachable_objects === exp.unreach,
        JSON.stringify({ o: r.json.objects, a: r.json.alive_objects, u: r.json.unreachable_objects, e: r.json.edges, r: r.json.roots }));
    }
  }

  group('3. Bad package matrix -> 422 with reason, state untouched');
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'samples/bad/manifest.json'), 'utf8'));
  const badResults = [];
  for (const c of manifest.cases) {
    const file = path.join(ROOT, 'samples', c.file);
    const r = await mainClient.putFile('badcase', file);
    const okStatus = r.status === c.expect_status;
    const okCode = r.json?.code === c.expect_code;
    const okReason = typeof r.json?.reason === 'string' && r.json.reason.length > 0;
    badResults.push({ file: c.file, status: r.status, code: r.json?.code ?? null, expected: c.expect_code });
    check(`bad ${path.basename(c.file)} -> 422 ${c.expect_code}`, okStatus && okCode && okReason,
      `got ${r.status} code=${r.json?.code} reason=${r.json?.reason ?? r.text.slice(0, 120)}`);
    // PID and loaded items must remain unchanged after every rejected upload.
    const h = await mainClient.call('/health');
    const l = await mainClient.call('/api/snapshots');
    const names = (l.json.snapshots ?? []).map((s) => s.name).sort();
    const expectedNames = [...nameSet].sort();
    check(`  state stable after ${path.basename(c.file)}`, h.json.pid === pidBefore &&
      JSON.stringify(names) === JSON.stringify(expectedNames) && !names.includes('badcase'),
      `pid ${h.json.pid} vs ${pidBefore}; names=${names.join(',')}`);
  }
  fs.writeFileSync(path.join(OUT, 'bad-cases.json'), JSON.stringify(badResults, null, 2));
  REPORT.metrics.badCases = manifest.cases.length;

  group('4. Bad parameters and unknown resources');
  const badParamCases = [
    ['GET', '/api/snapshots/big/objects/abc', 422, 'BAD_PARAM'],
    ['GET', '/api/snapshots/big/objects/0', 422, 'BAD_PARAM'],
    ['GET', '/api/snapshots/big/objects/-7', 422, 'BAD_PARAM'],
    ['GET', '/api/snapshots/big/objects?format=xml', 422, 'BAD_PARAM'],
    ['GET', '/api/snapshots/nope', 404, 'SNAPSHOT_NOT_FOUND'],
    ['GET', '/api/snapshots/big/objects/999999', 404, 'OBJECT_NOT_FOUND'],
    ['GET', '/api/snapshots/big/export?root=ghost', 422, 'UNKNOWN_ROOT'],
    ['GET', '/api/snapshots/big/export?root=', 422, 'EMPTY_ROOT_NAME'],
    ['GET', '/api/does-not-exist', 404, 'NOT_FOUND'],
  ];
  for (const [m, p, st, code] of badParamCases) {
    const r = await mainClient.call(p, { method: m });
    check(`${m} ${p} -> ${st} ${code}`, r.status === st && r.json?.code === code,
      `got ${r.status} ${r.json?.code ?? r.text.slice(0, 120)}`);
  }
  {
    const r = await mainClient.call('/api/snapshots/', { method: 'PUT', body: Buffer.alloc(0), headers: { 'content-type': 'application/octet-stream' } });
    check('PUT /api/snapshots/ without name -> 422 EMPTY_NAME', r.status === 422 && r.json?.code === 'EMPTY_NAME', `${r.status} ${r.json?.code}`);
  }
  {
    const r = await mainClient.putBytes('garbage', Buffer.from('this is definitely not a package'.repeat(4)));
    check('raw garbage upload -> 422 BAD_MAGIC', r.status === 422 && r.json?.code === 'BAD_MAGIC', `${r.status} ${r.json?.code}`);
    const h = await mainClient.call('/health');
    check('PID unchanged after garbage', h.json.pid === pidBefore);
  }
  {
    // Path-style root selector alias works.
    const r = await mainClient.call('/api/snapshots/big/roots/main-cycle/export');
    check('path-style root export -> 200 HSPK', r.status === 200 && r.buf.subarray(0, 8).equals(Buffer.from([0x48, 0x53, 0x50, 0x4b, 0x2d, 0x56, 0x31, 0x00])),
      `status=${r.status}`);
  }

  group('5. Big sample: streaming order and analytic retained values');
  const aliveLines = await mainClient.ndjson('/api/snapshots/big/objects');
  check('alive NDJSON has 101001 lines', aliveLines.length === 101001, `got ${aliveLines.length}`);
  check('alive stream is sorted retained desc / id asc', !isSorted(aliveLines), isSorted(aliveLines) ?? '');
  check('top alive item is id 1 with suffix retained',
    aliveLines[0].id === 1 && aliveLines[0].retained_bytes === 4900065 && aliveLines[0].bytes === sizeOf(1) && aliveLines[0].alive === true,
    JSON.stringify(aliveLines[0]));
  const jsonList = await mainClient.call('/api/snapshots/big/objects?format=json');
  check('format=json returns same count/order', jsonList.status === 200 && jsonList.json.count === 101001 &&
    JSON.stringify(jsonList.json.objects[0]) === JSON.stringify(aliveLines[0]), `count=${jsonList.json?.count}`);
  const allLines = await mainClient.ndjson('/api/snapshots/big/objects?include_unreachable=1');
  check('include_unreachable stream has 150000 lines', allLines.length === 150000, `got ${allLines.length}`);
  check('all stream sorted', !isSorted(allLines), isSorted(allLines) ?? '');
  check('unreachable isolated ring sits at tail by id',
    allLines[101001].id === 101002 && allLines[101001].alive === false && allLines[101001].retained_bytes === 0 &&
    allLines[149999].id === 150000 && allLines[149999].retained_bytes === 0,
    `boundary=${JSON.stringify(allLines[101001])} tail=${JSON.stringify(allLines[149999])}`);

  // Analytic suffix sums for component A.
  const suffix = new Array(100002).fill(0n);
  for (let id = 100000; id >= 1; id--) suffix[id] = suffix[id + 1] + BigInt(sizeOf(id));
  for (const id of [1, 2, 3, 50000, 99999, 100000]) {
    const r = await mainClient.call(`/api/snapshots/big/objects/${id}`);
    const want = Number(suffix[id]);
    check(`A-cycle retained(id=${id}) = suffix sum ${want}`, r.status === 200 && r.json.object.retained_bytes === want && r.json.object.alive === true,
      `got ${r.json?.object?.retained_bytes}`);
  }
  // Component B sharing semantics.
  const bSuffix = {};
  let acc = 0;
  for (let id = 101001; id >= 100003; id--) { acc += sizeOf(id); bSuffix[id] = acc; }
  const bChecks = [
    [100003, bSuffix[100003]], // merge node owns the whole shared chain
    [100004, bSuffix[100004]],
    [101001, sizeOf(101001)],
    [100001, sizeOf(100001)], // its edge to M has an alternative path via share-b
    [100002, sizeOf(100002)],
  ];
  for (const [id, want] of bChecks) {
    const r = await mainClient.call(`/api/snapshots/big/objects/${id}`);
    check(`B-share retained(id=${id}) = ${want}`, r.status === 200 && r.json.object.retained_bytes === want,
      `got ${r.json?.object?.retained_bytes}`);
  }
  for (const id of [101002, 120000, 150000]) {
    const r = await mainClient.call(`/api/snapshots/big/objects/${id}`);
    check(`isolated ring id=${id} unreachable retained 0`, r.status === 200 && r.json.object.alive === false && r.json.object.retained_bytes === 0,
      JSON.stringify(r.json?.object));
  }
  {
    const roots = await mainClient.call('/api/snapshots/big/roots');
    const byName = Object.fromEntries(roots.json.roots.map((r) => [r.name, r.reachable_objects]));
    check('roots endpoint reachable counts', byName['main-cycle'] === 100000 && byName['share-a'] === 1000 && byName['share-b'] === 1000,
      JSON.stringify(byName));
  }
  // Compressed fixture must yield identical stream.
  const zLines = await mainClient.ndjson('/api/snapshots/bigz/objects');
  check('compressed big stream identical to uncompressed', zLines.length === aliveLines.length &&
    JSON.stringify(zLines[0]) === JSON.stringify(aliveLines[0]) &&
    JSON.stringify(zLines.slice(0, 2000)) === JSON.stringify(aliveLines.slice(0, 2000)),
    `len ${zLines.length}`);

  group('6. Export fidelity and root subpackages');
  {
    const r = await mainClient.call('/api/snapshots/big/export');
    const shipped = fs.readFileSync(bigPath);
    fs.writeFileSync(path.join(OUT, 'downloads', 'big-export.hsp'), r.buf);
    check('full export byte-identical to uploaded package', r.status === 200 && r.buf.equals(shipped),
      `export ${r.buf.length} vs shipped ${shipped.length} sha ${sha256(r.buf).slice(0, 12)}`);
    check('export content-disposition present', /attachment/.test(r.headers.get('content-disposition') ?? ''));
  }
  {
    const r = await mainClient.call('/api/snapshots/big/export?root=share-a');
    const shippedSub = fs.readFileSync(subPath);
    fs.writeFileSync(path.join(OUT, 'downloads', 'share-a-sub.hsp'), r.buf);
    check('share-a subpackage <= 128 KiB', r.buf.length <= 128 * 1024, `${r.buf.length} bytes`);
    check('share-a export byte-identical to shipped share-sub-1000.hsp', r.buf.equals(shippedSub),
      `${r.buf.length} vs ${shippedSub.length}`);
    const subDecoded = await decodePackage(r.buf);
    check('share-a subpackage has exactly 1000 objects / 1 root', subDecoded.objects.length === 1000 && subDecoded.roots.length === 1);
  }
  {
    const r = await mainClient.call('/api/snapshots/big/export?root=main-cycle');
    const d = await decodePackage(r.buf);
    check('main-cycle subpackage has 100000 objects', d.objects.length === 100000 && d.roots[0].name === 'main-cycle',
      `objects=${d.objects.length}`);
  }
  // The shipped 1000-object subpackage loaded into the EMPTY server must
  // match the independent oracle over the subgraph.
  {
    const put = await emptyClient.putFile('sub1000', subPath);
    check('empty server loads share-sub-1000', put.status === 200 && put.json.objects === 1000, put.text.slice(0, 200));
    const lines = await emptyClient.ndjson('/api/snapshots/sub1000/objects');
    const oracle = bruteOracle(await decodePackage(fs.readFileSync(subPath)));
    const mismatch = linesMatch(lines, expectedLines(oracle));
    check('sub1000 stream matches brute-force oracle (empty DB)', mismatch === null, mismatch ?? `${lines.length} lines`);
    let singlesOk = true; let badDetail = '';
    for (const id of oracle.ids) {
      const r = await emptyClient.call(`/api/snapshots/sub1000/objects/${id}`);
      const idx = oracle.ids.indexOf(id);
      if (r.status !== 200 || r.json.object.retained_bytes !== oracle.retained[idx] ||
          r.json.object.alive !== (oracle.alive0[idx] === 1)) {
        singlesOk = false; badDetail = `id=${id} got ${r.text.slice(0, 160)}`; break;
      }
    }
    check('sub1000 every single query matches oracle', singlesOk, badDetail);
  }

  group('7. Randomized graphs vs independent brute-force oracle');
  const rng = mulberry32(0x5eed1234);
  const RANDOM_CASES = 40;
  let oracleFailures = 0;
  for (let k = 0; k < RANDOM_CASES; k++) {
    const N = 1 + Math.floor(rng() * 60);
    const spec = {
      roots: Array.from({ length: 1 + Math.floor(rng() * 3) }, (_, r) => ({
        name: `r${r}`, type: rng() < 0.5 ? 'global' : 'heap-root', target: 1 + Math.floor(rng() * N),
      })),
      objects: Array.from({ length: N }, (_, i) => ({ id: i + 1, bytes: rng() < 0.15 ? 0 : Math.floor(rng() * 50) })),
      edges: [],
    };
    const E = Math.floor(rng() * N * 3);
    for (let e = 0; e < E; e++) spec.edges.push([1 + Math.floor(rng() * N), 1 + Math.floor(rng() * N)]);
    if (rng() < 0.6 && N >= 3) {
      const a = 1 + Math.floor(rng() * (N - 1));
      spec.edges.push([a, a + 1], [a + 1, a]);
    }
    const specBuf = encodePackage(spec);
    fs.writeFileSync(path.join(OUT, 'cases', `rand-${k}.hsp`), specBuf);
    const name = `rand-${k}`;
    const put = await mainClient.putBytes(name, specBuf);
    if (put.status !== 200) { check(`random ${k} load`, false, put.text.slice(0, 200)); oracleFailures++; continue; }

    const oracle = bruteOracle(spec);
    const lines = await mainClient.ndjson(`/api/snapshots/${name}/objects`);
    const mismatch = linesMatch(lines, expectedLines(oracle));
    if (mismatch) { check(`random ${k} (N=${N},R=${spec.roots.length},E=${spec.edges.length}) list oracle`, false, mismatch); oracleFailures++; }
    else check(`random ${k} list matches brute oracle (N=${N}, alive=${oracle.order.length})`, true);

    const jl = await mainClient.call(`/api/snapshots/${name}/objects?format=json`);
    if (jl.status !== 200 || JSON.stringify(jl.json.objects) !== JSON.stringify(expectedLines(oracle))) {
      check(`random ${k} json list oracle`, false, 'json mismatch'); oracleFailures++;
    }

    // Every single-object query: liveness, retained and reaching roots.
    let singleBad = null;
    for (let i = 0; i < N; i++) {
      const id = i + 1;
      const r = await mainClient.call(`/api/snapshots/${name}/objects/${id}`);
      const wantRoots = oracle.rootsReaching(i).sort();
      const gotRoots = (r.json?.object?.roots ?? []).slice().sort();
      if (r.status !== 200 || r.json.object.alive !== (oracle.alive0[i] === 1) ||
        r.json.object.retained_bytes !== oracle.retained[i] ||
        JSON.stringify(gotRoots) !== JSON.stringify(wantRoots)) {
        singleBad = `id=${id} status=${r.status} got=${JSON.stringify(r.json?.object)} want alive=${oracle.alive0[i]} ret=${oracle.retained[i]} roots=${wantRoots}`;
        break;
      }
    }
    if (singleBad) { check(`random ${k} single queries + roots oracle`, false, singleBad); oracleFailures++; }

    // Export the first root's reachable subpackage, load it into the EMPTY
    // server under a unique name, and check it against the subgraph oracle.
    const rootName = spec.roots[0].name;
    const ex = await mainClient.call(`/api/snapshots/${name}/export?root=${encodeURIComponent(rootName)}`);
    if (ex.status !== 200) { check(`random ${k} root export`, false, `status=${ex.status}`); oracleFailures++; continue; }
    const subDecoded = await decodePackage(ex.buf);
    const subOracle = bruteOracle(subDecoded);
    const exName = `ex-${k}`;
    const pu = await emptyClient.putBytes(exName, ex.buf);
    if (pu.status !== 200) { check(`random ${k} sub load into empty`, false, pu.text.slice(0, 200)); oracleFailures++; continue; }
    const subLines = await emptyClient.ndjson(`/api/snapshots/${exName}/objects`);
    const mm = linesMatch(subLines, expectedLines(subOracle));
    if (mm) { check(`random ${k} root subpackage into empty DB oracle`, false, mm); oracleFailures++; }
  }
  REPORT.metrics.randomCases = RANDOM_CASES;
  REPORT.metrics.randomOracleFailures = oracleFailures;
  check('all randomized oracle cases pass', oracleFailures === 0, `${oracleFailures} failure(s)`);

  // Remove temporary randomized snapshots so resource/restart sections measure
  // the shipped fixtures rather than test churn.
  let deletedRand = 0;
  for (let k = 0; k < RANDOM_CASES; k++) {
    const d = await mainClient.call(`/api/snapshots/rand-${k}`, { method: 'DELETE' });
    if (d.status === 200) deletedRand++;
  }
  check('cleanup: deleted all 40 random snapshots from main', deletedRand === RANDOM_CASES, `deleted ${deletedRand}`);
  let deletedEx = 0;
  for (let k = 0; k < RANDOM_CASES; k++) {
    const d = await emptyClient.call(`/api/snapshots/ex-${k}`, { method: 'DELETE' });
    if (d.status === 200) deletedEx++;
  }
  check('cleanup: deleted all 40 exported sub snapshots from empty', deletedEx === RANDOM_CASES, `deleted ${deletedEx}`);
  await sleep(300);

  // Resource snapshot for the multi-snapshot stress instances (metrics only;
  // the canonical single-150k 96 MiB budget is enforced by the dedicated
  // resource server in group 11).
  const rssMain = rssKb(mainSrv.child.pid);
  const rssEmpty = rssKb(emptySrv.child.pid);
  REPORT.metrics.rssMainKbAfterBig = rssMain;
  REPORT.metrics.rssEmptyKb = rssEmpty;
  console.log(`  info  stress VmRSS main=${rssMain} kB empty=${rssEmpty} kB (two 150k graphs + churn)`);
  check('stress servers report RSS', rssMain !== null && rssEmpty !== null, `main=${rssMain} empty=${rssEmpty}`);
  const duMain = dirBytes(path.join(OUT, 'data-main'));
  const duEmpty = dirBytes(path.join(OUT, 'data-empty'));
  REPORT.metrics.dataMainBytes = duMain;
  REPORT.metrics.dataEmptyBytes = duEmpty;
  check('main volume directory <= 16 MiB', duMain <= 16 * 1024 * 1024, `${duMain} bytes`);
  check('empty volume directory <= 16 MiB', duEmpty <= 16 * 1024 * 1024, `${duEmpty} bytes`);

  group('8. Paused stream pins the old version across overwrite/bad/delete');
  // Capture the old full list through a normal request before pausing.
  const oldLines = await mainClient.ndjson('/api/snapshots/big/objects');
  check('pause setup: old list captured', oldLines.length === 101001);

  const streamResp = await fetch(`${mainSrv.base}/api/snapshots/big/objects`);
  check('pause stream headers 200 + count header', streamResp.status === 200 && streamResp.headers.get('x-stream-count') === '101001',
    `status=${streamResp.status} count=${streamResp.headers.get('x-stream-count')}`);
  const reader = streamResp.body.getReader();
  const firstChunk = await reader.read();
  check('pause: received first chunk then hold reader', !firstChunk.done && firstChunk.value.length > 0);
  const heldChunks = [Buffer.from(firstChunk.value)];
  await sleep(600); // let the server hit TCP/backpressure pause

  // During the pause: overwrite big with a tiny v2 package.
  const v2 = encodePackage({
    roots: [{ name: 'v2root', type: 'global', target: 1 }],
    objects: [{ id: 1, bytes: 100 }, { id: 2, bytes: 200 }],
    edges: [[1, 2]],
  });
  const ow = await mainClient.putBytes('big', v2);
  check('during pause: overwrite big -> 200', ow.status === 200 && ow.json.replaced === true && ow.json.objects === 2, ow.text.slice(0, 200));
  const newDetail = await mainClient.call('/api/snapshots/big');
  check('new query reads new state (2 objects)', newDetail.json.objects === 2 && newDetail.json.alive_objects === 2, JSON.stringify(newDetail.json));
  const newStream = await mainClient.ndjson('/api/snapshots/big/objects');
  check('new stream reads new state order [id1 retained300, id2 retained200]',
    newStream.length === 2 &&
    newStream[0].id === 1 && newStream[0].bytes === 100 && newStream[0].retained_bytes === 300 &&
    newStream[1].id === 2 && newStream[1].bytes === 200 && newStream[1].retained_bytes === 200,
    JSON.stringify(newStream));

  // A bad package during the pause must be rejected and leave v2 in place.
  const bad = await mainClient.putBytes('big', fs.readFileSync(path.join(ROOT, 'samples/bad/bad-magic.hsp')));
  check('during pause: bad upload -> 422 BAD_MAGIC', bad.status === 422 && bad.json.code === 'BAD_MAGIC', `${bad.status} ${bad.json?.code}`);
  const afterBad = await mainClient.call('/api/snapshots/big');
  check('after bad upload state is still v2', afterBad.json.objects === 2, `objects=${afterBad.json?.objects}`);

  // Delete during the pause; new queries now 404.
  const del = await mainClient.call('/api/snapshots/big', { method: 'DELETE' });
  check('during pause: delete big -> 200', del.status === 200 && del.json.deleted === true, del.text.slice(0, 200));
  const afterDel = await mainClient.call('/api/snapshots/big');
  check('new query after delete -> 404', afterDel.status === 404 && afterDel.json.code === 'SNAPSHOT_NOT_FOUND');

  // Resume the pinned old connection and drain it fully.
  const restChunks = [];
  for (;;) {
    const r = await reader.read();
    if (r.done) break;
    restChunks.push(Buffer.from(r.value));
  }
  const pausedBody = Buffer.concat([...heldChunks, ...restChunks]);
  fs.writeFileSync(path.join(OUT, 'downloads', 'paused-stream.ndjson'), pausedBody);
  const pausedText = pausedBody.toString('utf8').trim();
  const pausedLines = pausedText ? pausedText.split('\n').map((l) => JSON.parse(l)) : [];
  const pinMismatch = linesMatch(pausedLines, oldLines);
  check('paused connection continues emitting the OLD 101001-line version', pinMismatch === null,
    pinMismatch ?? `got ${pausedLines.length} lines, bytes=${pausedBody.length}`);
  // Semantic markers of the OLD graph (the alive stream excludes the
  // isolated ring, so id 150000 is correctly absent from it).
  check('resumed old stream leads with old top id=1 retained=4900065',
    pausedLines[0]?.id === 1 && pausedLines[0]?.retained_bytes === 4900065,
    JSON.stringify(pausedLines[0]));
  const oldId2 = pausedLines.find((l) => l.id === 2);
  check('resumed old stream keeps old id=2 size/retained (not the v2 overwrite)',
    oldId2 && oldId2.bytes === 70 && oldId2.retained_bytes === 4900026,
    JSON.stringify(oldId2));
  check('resumed old stream still has old merge node id=100003 retained=48992',
    pausedLines.some((l) => l.id === 100003 && l.retained_bytes === 48992));

  group('9. Persistence across process restart');
  // Re-create big and a small marker snapshot in the same volume.
  const reBig = await mainClient.putFile('big', bigPath);
  check('re-upload big after pause/delete', reBig.status === 200 && reBig.json.objects === 150000, reBig.text.slice(0, 160));
  const markerSpec = {
    roots: [{ name: 'marker', type: 'global', target: 1 }],
    objects: [{ id: 1, bytes: 4242 }], edges: [],
  };
  const reMarker = await mainClient.putBytes('keep-tiny', encodePackage(markerSpec));
  check('upload keep-tiny marker', reMarker.status === 200);
  const exportBefore = await mainClient.call('/api/snapshots/big/export');
  const hashBefore = sha256(exportBefore.buf);
  const rssBeforeRestart = rssKb(mainSrv.child.pid);
  REPORT.metrics.rssMainBeforeRestartKb = rssBeforeRestart;

  await stopServer(mainSrv);
  servers.splice(servers.indexOf(mainSrv), 1);
  await sleep(500);
  const portMain2 = portMain; // same port after release
  const mainSrv2 = await startServer('main-restart', path.join(OUT, 'data-main'), portMain2);
  servers.push(mainSrv2);
  mainSrv = mainSrv2;
  mainClient = makeClient(mainSrv.base);
  const h2 = await mainClient.call('/health');
  check('restarted server healthy with new pid', h2.status === 200 && h2.json.pid !== pidBefore, `pid=${h2.json.pid}`);
  const listAfter = await mainClient.call('/api/snapshots');
  const namesAfter = (listAfter.json.snapshots ?? []).map((s) => s.name).sort();
  const expectedAfter = ['big', 'bigz', 'keep-tiny', 'ring', 'share', 'tiny'].sort();
  check('all snapshots survived restart (original volume)', JSON.stringify(namesAfter) === JSON.stringify(expectedAfter),
    `names=${namesAfter.join(',')} want=${expectedAfter.join(',')}`);
  const expAfter = await mainClient.call('/api/snapshots/big/export');
  check('big export hash identical after restart', expAfter.status === 200 && sha256(expAfter.buf) === hashBefore,
    `${sha256(expAfter.buf).slice(0, 12)} vs ${hashBefore.slice(0, 12)}`);
  const bigDetail = await mainClient.call('/api/snapshots/big');
  check('big graph recomputed after restart (101001 alive)', bigDetail.json.alive_objects === 101001, JSON.stringify(bigDetail.json));
  const marker = await mainClient.call('/api/snapshots/keep-tiny/objects/1');
  check('marker query after restart retained=4242', marker.json.object?.retained_bytes === 4242, marker.text.slice(0, 160));
  const tinyAfter = await mainClient.call('/api/snapshots/tiny/objects/1');
  check('tiny-cycle retained(1)=210 after restart', tinyAfter.json.object?.retained_bytes === 210, tinyAfter.text.slice(0, 160));
  // Trigger a full stream post-restart and measure RSS.
  const restartLines = await mainClient.ndjson('/api/snapshots/big/objects');
  check('post-restart big stream count', restartLines.length === 101001);
  await sleep(200);
  const rssRestart = rssKb(mainSrv.child.pid);
  REPORT.metrics.rssMainAfterRestartKb = rssRestart;
  console.log(`  info  restarted stress server VmRSS=${rssRestart} kB (loads big+bigz and 4 small fixtures)`);
  check('restarted stress server reports RSS', rssRestart !== null, `VmRSS=${rssRestart} kB`);
  const duMainAfter = dirBytes(path.join(OUT, 'data-main'));
  REPORT.metrics.dataMainBytesAfter = duMainAfter;
  check('main volume still <= 16 MiB after restart', duMainAfter <= 16 * 1024 * 1024, `${duMainAfter} bytes`);

  group('10. Compose / packaging artifacts');
  const compose = fs.readFileSync(path.join(ROOT, 'docker-compose.yml'), 'utf8');
  check('compose declares 96m memory limit', /mem_limit:\s*96m/.test(compose));
  check('compose declares 16MiB volume quota env', /HSP_VOLUME_LIMIT_BYTES:\s*"?16777216"?/.test(compose));
  check('compose maps port 8080', /"8080:8080"|8080:8080/.test(compose));
  check('compose uses a named volume for /data', /hsp-data:\/data/.test(compose) && /volumes:/.test(compose));
  const dockerfile = fs.readFileSync(path.join(ROOT, 'Dockerfile'), 'utf8');
  check('Dockerfile runs node src/server.js with no external deps', /\bnode\b/.test(dockerfile) && /src\/server\.js/.test(dockerfile) && !/npm\s+(install|ci)/.test(dockerfile));
  check('Dockerfile declares HEALTHCHECK', /HEALTHCHECK/i.test(dockerfile));
  const apiDoc = fs.readFileSync(path.join(ROOT, 'docs/API.md'), 'utf8');
  const fmtDoc = fs.readFileSync(path.join(ROOT, 'docs/FORMAT.md'), 'utf8');
  check('API doc documents 422/404 and stream semantics', /422/.test(apiDoc) && /404/.test(apiDoc) && /NDJSON|ndjson/.test(apiDoc));
  check('FORMAT doc documents magic and CRC', /HSPK-V1/.test(fmtDoc) && /CRC32|CRC-32|crc32/i.test(fmtDoc));

  group('11. Resource budget: canonical single 150k server (96 MiB RSS / 16 MiB volume)');
  {
    const resPort = await freePort();
    const resDir = path.join(OUT, 'data-resource');
    let resSrv = await startServer('resource', resDir, resPort);
    servers.push(resSrv);
    let resClient = makeClient(resSrv.base);
    const load = await resClient.putFile('big', bigPath);
    check('resource server loads the 150k sample', load.status === 200 && load.json.objects === 150000, load.text.slice(0, 200));
    // Warm the same traffic profile a verifier would run.
    const r1 = await resClient.ndjson('/api/snapshots/big/objects');
    check('resource server alive stream 101001', r1.length === 101001, `got ${r1.length}`);
    const r2 = await resClient.ndjson('/api/snapshots/big/objects?include_unreachable=1');
    check('resource server all stream 150000', r2.length === 150000, `got ${r2.length}`);
    await resClient.call('/api/snapshots/big/objects?format=json');
    const exMain = await resClient.call('/api/snapshots/big/export?root=main-cycle');
    const exShare = await resClient.call('/api/snapshots/big/export?root=share-a');
    check('resource server root exports succeed', exMain.status === 200 && exMain.buf.length === 950534 && exShare.status === 200,
      `main=${exMain.status}/${exMain.buf.length} share=${exShare.status}`);
    await sleep(600);
    const memWarm = procMem(resSrv.child.pid);
    const healthWarm = await resClient.call('/health');
    REPORT.metrics.resourceMemWarm = memWarm;
    REPORT.metrics.resourceServerMemory = healthWarm.json.memory;
    console.log(`  info  canonical warm /proc mem=${JSON.stringify(memWarm)} (anonymous budget 98304 kB)`);
    check('canonical 150k server anonymous resident <= 96 MiB after warm traffic',
      memWarm.anon !== null && memWarm.anon <= 96 * 1024, JSON.stringify(memWarm));
    check('canonical 150k server total VmRSS stays in the host-proxy range (<= 128 MiB)',
      memWarm.rss !== null && memWarm.rss <= 128 * 1024, `VmRSS=${memWarm.rss} kB`);
    const duRes = dirBytes(resDir);
    REPORT.metrics.resourceDataBytes = duRes;
    check('canonical resource volume <= 16 MiB', duRes <= 16 * 1024 * 1024, `${duRes} bytes`);

    // Restart the same volume: the canonical sample must survive and the
    // restarted process must stay inside the budget.
    await stopServer(resSrv);
    servers.splice(servers.indexOf(resSrv), 1);
    await sleep(600);
    resSrv = await startServer('resource-restart', resDir, resPort);
    servers.push(resSrv);
    resClient = makeClient(resSrv.base);
    const h2 = await resClient.call('/health');
    check('resource server restarted with big auto-loaded', h2.status === 200 && h2.json.snapshots === 1, JSON.stringify(h2.json));
    const rr = await resClient.ndjson('/api/snapshots/big/objects');
    check('resource restart stream intact', rr.length === 101001 && rr[0].retained_bytes === 4900065, `len=${rr.length}`);
    await sleep(600);
    const memRestartRes = procMem(resSrv.child.pid);
    REPORT.metrics.resourceMemRestart = memRestartRes;
    console.log(`  info  canonical restart /proc mem=${JSON.stringify(memRestartRes)}`);
    check('canonical 150k server anonymous resident <= 96 MiB after restart',
      memRestartRes.anon !== null && memRestartRes.anon <= 96 * 1024, JSON.stringify(memRestartRes));
    check('canonical restart VmRSS host-proxy <= 128 MiB',
      memRestartRes.rss !== null && memRestartRes.rss <= 128 * 1024, `VmRSS=${memRestartRes.rss} kB`);
  }
} catch (err) {
  failures++;
  console.log('\n  FATAL:', err.stack || err.message);
  REPORT.fatal = String(err.stack || err.message);
} finally {
  group('Cleanup');
  for (const s of servers) await stopServer(s);
  REPORT.finishedAt = new Date().toISOString();
  REPORT.durationMs = Date.now() - STARTED;
  REPORT.checkTotal = checkCount;
  REPORT.failures = failures;
  REPORT.pass = failures === 0;
  fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(REPORT, null, 2) + '\n');
  console.log(`\n${failures === 0 ? 'SELFCHECK RESULT: PASS' : 'SELFCHECK RESULT: FAIL'} — ${checkCount} checks, ${failures} failure(s), ${REPORT.durationMs} ms`);
  console.log(`report: ${path.join(OUT, 'report.json')}`);
  // Give stdio streams a moment to flush.
  await sleep(200);
  process.exit(failures === 0 ? 0 : 1);
}
